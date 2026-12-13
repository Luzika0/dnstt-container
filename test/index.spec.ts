import { afterEach, describe, expect, it, vi } from "vitest";
import worker, { DnsttContainer } from "../src/index";

const runtimeEnv = {
	DNSTT_DOMAIN: "t.example.com",
	DNSTT_UPSTREAM: "127.0.0.1:22",
	DNSTT_PRIVATE_KEY: "a".repeat(64),
};

function makeEnv() {
	const fetch = vi.fn(async () => new Response("ok"));
	const getByName = vi.fn(() => ({ fetch }));
	return {
		env: { MY_CONTAINER: { getByName }, ...runtimeEnv } as unknown as Env,
		fetch,
		getByName,
	};
}

function makeContainer(running = false) {
	const health = vi.fn(async () => new Response(null, { status: 200 }));
	const forward = vi.fn(async (_request: Request) => new Response("forwarded"));
	let resolveExit!: () => void;
	const container = {
		running,
		images: { base: "container-image" },
		start: vi.fn(() => { container.running = true; }),
		setInactivityTimeout: vi.fn(async () => {}),
		monitor: vi.fn(() => new Promise<void>((resolve) => { resolveExit = resolve; })),
		getTcpPort: vi.fn(() => ({
			fetch: (request: Request | string) =>
				typeof request === "string" ? health() : forward(request),
		})),
	};
	const waitUntil = vi.fn();
	const object = Object.create(DnsttContainer.prototype) as DnsttContainer;
	Object.defineProperty(object, "ctx", {
		value: { container, waitUntil, id: { toString: () => "test-id" } },
	});
	Object.defineProperty(object, "env", { value: runtimeEnv });
	return { object, container, health, forward, waitUntil, resolveExit };
}

afterEach(() => vi.restoreAllMocks());

describe("Worker routes", () => {
	it("shows service information without starting a container", async () => {
		const { env, getByName } = makeEnv();
		const response = await worker.fetch(new Request("https://example.com/"), env);
		expect(response.status).toBe(200);
		expect(await response.text()).toContain("dnstt-cloudflare");
		expect(getByName).not.toHaveBeenCalled();
	});

	it("routes health checks to the single named dnstt instance", async () => {
		const { env, getByName } = makeEnv();
		const response = await worker.fetch(new Request("https://example.com/health"), env);
		expect(response.status).toBe(200);
		expect(getByName).toHaveBeenCalledWith("dnstt-server");
	});

	it("returns 404 for unknown paths", async () => {
		const { env, getByName } = makeEnv();
		const response = await worker.fetch(new Request("https://example.com/nope"), env);
		expect(response.status).toBe(404);
		expect(getByName).not.toHaveBeenCalled();
	});
});

describe("dnstt Container lifecycle", () => {
	it("starts the image with dnstt settings and waits for health", async () => {
		const { object, container, forward } = makeContainer();
		await object.fetch(new Request("https://example.com/health"));
		expect(container.start).toHaveBeenCalledWith({
			image: container.images.base,
			instance: "lite",
			enableInternet: true,
			env: {
				...runtimeEnv,
				DNSTT_LISTEN: ":5300",
				HTTP_ADDR: ":8080",
			},
		});
		expect(container.setInactivityTimeout).toHaveBeenCalledWith(300_000);
		expect(forward).toHaveBeenCalledOnce();
	});

	it("retries until the HTTP health endpoint is ready", async () => {
		vi.spyOn(scheduler, "wait").mockResolvedValue(undefined);
		const { object, health, forward } = makeContainer();
		health.mockResolvedValueOnce(new Response(null, { status: 503 }));
		await object.fetch(new Request("https://example.com/health"));
		expect(health).toHaveBeenCalledTimes(2);
		expect(forward).toHaveBeenCalledOnce();
	});

	it("bounds readiness retries", async () => {
		vi.spyOn(scheduler, "wait").mockResolvedValue(undefined);
		const { object, health, forward } = makeContainer();
		health.mockResolvedValue(new Response(null, { status: 503 }));
		await expect(object.fetch(new Request("https://example.com/health")))
			.rejects.toThrow("did not become healthy");
		expect(health).toHaveBeenCalledTimes(100);
		expect(forward).not.toHaveBeenCalled();
	});

	it("forwards the HTTP request after health succeeds", async () => {
		const { object, forward } = makeContainer(true);
		await object.fetch(new Request("https://example.com/health?check=1"));
		const forwarded = forward.mock.calls[0][0] as Request;
		expect(forwarded.url).toBe("http://dnstt-container/health?check=1");
	});
});
