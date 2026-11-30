import { request as httpRequest, createServer, type Server } from "node:http";
import { connect } from "node:net";

export interface Allowed {
	host: string;
	port: number;
}

/**
 * Seatbelt can only match `localhost` or `*` in network rules, never hostnames, so the sandbox may talk
 * only to this loopback proxy and the proxy enforces the host allowlist by name.
 */
export async function startEgressProxy(allowed: Allowed[]): Promise<{ port: number; close: () => void }> {
	const ok = (host: string, port: number) => allowed.some((a) => a.host === host && a.port === port);
	const server: Server = createServer((req, res) => {
		// Plain-HTTP forward proxying (an http:// Office URL).
		let url: URL;
		try {
			url = new URL(req.url ?? "");
		} catch {
			res.writeHead(400).end();
			return;
		}
		const port = Number(url.port || 80);
		if (url.protocol !== "http:" || !ok(url.hostname, port)) {
			res.writeHead(403).end("blocked by worker egress policy");
			return;
		}
		const upstream = httpRequest(
			{ host: url.hostname, port, path: url.pathname + url.search, method: req.method, headers: req.headers },
			(up) => {
				res.writeHead(up.statusCode ?? 502, up.headers);
				up.pipe(res);
			},
		);
		upstream.on("error", () => res.writeHead(502).end());
		req.pipe(upstream);
	});
	server.on("connect", (req, socket, head) => {
		const [host, rawPort] = (req.url ?? "").split(":");
		const port = Number(rawPort || 443);
		if (!ok(host, port)) {
			socket.end("HTTP/1.1 403 Forbidden\r\n\r\n");
			return;
		}
		const upstream = connect(port, host, () => {
			socket.write("HTTP/1.1 200 Connection Established\r\n\r\n");
			upstream.write(head);
			upstream.pipe(socket);
			socket.pipe(upstream);
		});
		const drop = () => {
			upstream.destroy();
			socket.destroy();
		};
		upstream.on("error", drop);
		socket.on("error", drop);
	});
	await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
	const port = (server.address() as { port: number }).port;
	return {
		port,
		close: () => {
			server.closeAllConnections();
			server.close();
		},
	};
}
