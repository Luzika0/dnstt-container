import { DurableObject } from "cloudflare:workers";

const PORT = 8080;
const INACTIVITY_TIMEOUT_MS = 5 * 60 * 1000;

export class DnsttContainer extends DurableObject<Env> {
	private starting: Promise<void> | undefined;
	private monitoring: Promise<void> | undefined;

	constructor(ctx: DurableObjectState, env: Env) {
		super(ctx, env);
		if (ctx.container?.running) {
			void ctx.blockConcurrencyWhile(() =>
				ctx.container!.setInactivityTimeout(INACTIVITY_TIMEOUT_MS),
			);
			this.observeExit();
		}
	}

	async fetch(request: Request): Promise<Response> {
		this.starting ??= this.startAndWaitForHealth().finally(() => {
			this.starting = undefined;
		});
		await this.starting;
		const url = new URL(request.url);
		url.protocol = "http:";
		url.host = "dnstt-container";
		const forwarded = new Request(url, request);
		forwarded.headers.delete("host");
		return this.ctx.container!.getTcpPort(PORT).fetch(forwarded);
	}

	private async startAndWaitForHealth(): Promise<void> {
		const container = this.ctx.container!;
		if (!container.running) {
			container.start({
				image: container.images.base,
				instance: "lite",
				enableInternet: true,
				env: {
					DNSTT_DOMAIN: this.env.DNSTT_DOMAIN,
					DNSTT_UPSTREAM: this.env.DNSTT_UPSTREAM,
					DNSTT_PRIVATE_KEY: this.env.DNSTT_PRIVATE_KEY,
					DNSTT_LISTEN: ":5300",
					HTTP_ADDR: ":8080",
				},
			});
		}
		this.observeExit();
		await container.setInactivityTimeout(INACTIVITY_TIMEOUT_MS);
		const port = container.getTcpPort(PORT);
		for (let attempt = 0; attempt < 100; attempt++) {
			try {
				const response = await port.fetch("http://dnstt-container/health", {
					signal: AbortSignal.timeout(1000),
				});
				await response.body?.cancel();
				if (response.ok) return;
			} catch {}
			await scheduler.wait(200);
		}
		throw new Error("dnstt Container did not become healthy on TCP port 8080");
	}

	private observeExit(): void {
		if (this.monitoring) return;
		this.monitoring = this.ctx.container!.monitor()
			.then(() => console.log("dnstt Container exited"))
			.catch((error: unknown) => console.error("dnstt Container failed:", error))
			.finally(() => { this.monitoring = undefined; });
		this.ctx.waitUntil(this.monitoring);
	}
}

export interface Env {
	MY_CONTAINER: DurableObjectNamespace<DnsttContainer>;
	DNSTT_DOMAIN: string;
	DNSTT_UPSTREAM: string;
	DNSTT_PRIVATE_KEY: string;
}

export default {
	async fetch(request: Request, env: Env): Promise<Response> {
		const url = new URL(request.url);
		if (url.pathname === "/") {
			return new Response("dnstt-cloudflare\nGET /health - check the container process\n", {
				headers: { "content-type": "text/plain; charset=utf-8" },
			});
		}
		if (url.pathname === "/health") {
			return env.MY_CONTAINER.getByName("dnstt-server").fetch(request);
		}
		return new Response("Not found\n", { status: 404 });
	},
};
