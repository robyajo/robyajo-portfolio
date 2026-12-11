import { describe, expect, it, vi } from "vitest";
import { POST } from "@/app/api/chat/route";

describe("POST /api/chat", () => {
  it("rejects empty messages array with 400", async () => {
    const req = new Request("http://localhost:3000/api/chat", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ messages: [] }),
    });

    const res = await POST(req);
    expect(res.status).toBe(400);
    const json = await res.json();
    expect(json.error).toBeDefined();
  });

  it("handles upstream LLM streaming and converts to plain text stream", async () => {
    const mockSSE = [
      'data: {"choices":[{"delta":{"content":"Halo"}}]}\n\n',
      'data: {"choices":[{"delta":{"content":" Roby!"}}]}\n\n',
      "data: [DONE]\n\n",
    ].join("");

    const encoder = new TextEncoder();
    const stream = new ReadableStream({
      start(controller) {
        controller.enqueue(encoder.encode(mockSSE));
        controller.close();
      },
    });

    const fetchSpy = vi.spyOn(globalThis, "fetch").mockResolvedValueOnce(
      new Response(stream, {
        status: 200,
        headers: { "Content-Type": "text/event-stream" },
      }),
    );

    const req = new Request("http://localhost:3000/api/chat", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        messages: [{ role: "user", content: "Halo" }],
      }),
    });

    const res = await POST(req);
    expect(res.status).toBe(200);
    expect(res.headers.get("content-type")).toContain("text/event-stream");

    const text = await res.text();
    expect(text).toBe("Halo Roby!");

    fetchSpy.mockRestore();
  });

  it("returns error response if upstream LLM fails", async () => {
    const fetchSpy = vi
      .spyOn(globalThis, "fetch")
      .mockResolvedValue(
        new Response("Service Unavailable", { status: 503 }),
      );

    const req = new Request("http://localhost:3000/api/chat", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        messages: [{ role: "user", content: "Halo" }],
      }),
    });

    const res = await POST(req);
    expect(res.status).toBe(503);
    const json = await res.json();
    expect(json.error).toBe("Gagal terhubung ke AI Gateway.");

    fetchSpy.mockRestore();
  });

  it("fails over to secondary provider if primary returns 503", async () => {
    const mockSSE = [
      'data: {"choices":[{"delta":{"content":"Halo dari fallback!"}}]}\n\n',
      "data: [DONE]\n\n",
    ].join("");
    const encoder = new TextEncoder();
    const fallbackStream = new ReadableStream({
      start(controller) {
        controller.enqueue(encoder.encode(mockSSE));
        controller.close();
      },
    });

    let callCount = 0;
    const fetchSpy = vi.spyOn(globalThis, "fetch").mockImplementation(async () => {
      callCount += 1;
      if (callCount === 1) {
        return new Response("Primary Gateway 502 Bad Gateway", { status: 502 });
      }
      return new Response(fallbackStream, {
        status: 200,
        headers: { "Content-Type": "text/event-stream" },
      });
    });

    const req = new Request("http://localhost:3000/api/chat", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        messages: [{ role: "user", content: "Halo" }],
      }),
    });

    const res = await POST(req);
    expect(res.status).toBe(200);
    const text = await res.text();
    expect(text).toBe("Halo dari fallback!");
    expect(callCount).toBe(2);

    fetchSpy.mockRestore();
  });

  it("supports non-streaming JSON responses when stream is false", async () => {
    const fetchSpy = vi.spyOn(globalThis, "fetch").mockResolvedValueOnce(
      new Response(
        JSON.stringify({
          model: "free-combo",
          choices: [{ message: { role: "assistant", content: "Halo JSON" } }],
          usage: { total_tokens: 12 },
        }),
        { status: 200, headers: { "Content-Type": "application/json" } },
      ),
    );

    const req = new Request("http://localhost:3000/api/chat", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        stream: false,
        messages: [{ role: "user", content: "Halo" }],
      }),
    });

    const res = await POST(req);
    expect(res.status).toBe(200);
    const json = await res.json();
    expect(json.content).toBe("Halo JSON");
    expect(json.model).toBe("free-combo");

    fetchSpy.mockRestore();
  });

  it("surfaces 401/403 authentication errors clearly without masking", async () => {
    const fetchSpy = vi.spyOn(globalThis, "fetch").mockResolvedValueOnce(
      new Response(JSON.stringify({ error: { message: "Forbidden" } }), {
        status: 403,
      }),
    );

    const req = new Request("http://localhost:3000/api/chat", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        messages: [{ role: "user", content: "Halo" }],
      }),
    });

    const res = await POST(req);
    expect(res.status).toBe(403);
    const json = await res.json();
    expect(json.code).toBe("forbidden");
    expect(json.error).toContain("403");

    fetchSpy.mockRestore();
  });

  it("fails over when primary SSE stream emits an immediate upstream error", async () => {
    const encoder = new TextEncoder();
    const errorStream = new ReadableStream({
      start(controller) {
        controller.enqueue(
          encoder.encode(
            'data: {"error":{"message":"Error: authentication required"}}\n\n',
          ),
        );
        controller.close();
      },
    });
    const okStream = new ReadableStream({
      start(controller) {
        controller.enqueue(
          encoder.encode(
            'data: {"choices":[{"delta":{"content":"Fallback sukses!"}}]}\n\ndata: [DONE]\n\n',
          ),
        );
        controller.close();
      },
    });

    let callCount = 0;
    const fetchSpy = vi.spyOn(globalThis, "fetch").mockImplementation(async () => {
      callCount += 1;
      if (callCount === 1) {
        return new Response(errorStream, {
          status: 200,
          headers: { "Content-Type": "text/event-stream" },
        });
      }
      return new Response(okStream, {
        status: 200,
        headers: { "Content-Type": "text/event-stream" },
      });
    });

    const req = new Request("http://localhost:3000/api/chat", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        messages: [{ role: "user", content: "Halo" }],
      }),
    });

    const res = await POST(req);
    expect(res.status).toBe(200);
    const text = await res.text();
    expect(text).toBe("Fallback sukses!");
    expect(callCount).toBe(2);

    fetchSpy.mockRestore();
  });
});
