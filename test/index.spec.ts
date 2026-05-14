import {
	env,
	createExecutionContext,
	waitOnExecutionContext,
	SELF,
	fetchMock,
} from "cloudflare:test";
import { describe, it, expect, beforeAll, afterEach } from "vitest";
import worker from "../src/index";

const IncomingRequest = Request<unknown, IncomingRequestCfProperties>;

beforeAll(() => {
	fetchMock.activate();
	fetchMock.disableNetConnect();
});
afterEach(() => fetchMock.assertNoPendingInterceptors());

function makeUploadRequest(opts: {
	url?: string;
	auth?: string;
	fields?: Record<string, string>;
	fileName?: string;
	fileBody?: string;
}) {
	const fd = new FormData();
	for (const [k, v] of Object.entries(opts.fields ?? {})) fd.set(k, v);
	fd.set(
		"file",
		new File([opts.fileBody ?? "hello"], opts.fileName ?? "a.txt", {
			type: "text/plain",
		}),
	);
	const headers = new Headers();
	if (opts.auth) headers.set("authorization", opts.auth);
	return new IncomingRequest(opts.url ?? "https://x.test/upload", {
		method: "POST",
		headers,
		body: fd,
	});
}

describe("git-uploader worker", () => {
	it("GET / returns health json", async () => {
		const ctx = createExecutionContext();
		const res = await worker.fetch(
			new IncomingRequest("https://x.test/"),
			env,
			ctx,
		);
		await waitOnExecutionContext(ctx);
		expect(res.status).toBe(200);
		expect(await res.json()).toEqual({ ok: true, service: "git-uploader" });
	});

	it("rejects non-multipart upload with 400", async () => {
		const res = await SELF.fetch("https://x.test/upload", {
			method: "POST",
			headers: { "content-type": "application/json" },
			body: "{}",
		});
		expect(res.status).toBe(400);
	});

	it("requires token/owner/repo when not configured", async () => {
		const req = makeUploadRequest({ fields: {} });
		const ctx = createExecutionContext();
		// 显式清空，避免本地 .dev.vars 干扰
		// 注：worker-configuration.d.ts 由 `wrangler types` 生成，会把这些 vars 的类型
		// 收窄为字面量 ""（取自 wrangler.jsonc 的默认值），用 `as Env` 兜底，避免字面量
		// 类型不兼容，运行时行为不变。
		const emptyEnv = {
			...env,
			GITHUB_TOKEN: "",
			GITHUB_OWNER: "",
			GITHUB_REPO: "",
			GITHUB_DEFAULT_PATH: "",
			GITHUB_DEFAULT_BRANCH: "",
			AUTH_KEY: "",
		} as Env;
		const res = await worker.fetch(req, emptyEnv, ctx);
		await waitOnExecutionContext(ctx);
		expect(res.status).toBe(400);
		const body = (await res.json()) as { error: string };
		expect(body.error).toMatch(/token|owner|repo/);
	});

	it("uploads new file: existing repo + 404 on get sha + PUT contents", async () => {
		const pool = fetchMock.get("https://api.github.com");
		pool.intercept({ path: "/repos/octocat/myrepo", method: "GET" }).reply(200, {
			name: "myrepo",
		});
		pool
			.intercept({ path: "/repos/octocat/myrepo/contents/dir/a.txt", method: "GET" })
			.reply(404, { message: "Not Found" });
		pool
			.intercept({ path: "/repos/octocat/myrepo/contents/dir/a.txt", method: "PUT" })
			.reply(201, (opts) => {
				const body = JSON.parse(opts.body as string);
				expect(body.content).toBe(btoa("hello"));
				expect(body.message).toBe("upload via worker");
				expect(body.sha).toBeUndefined();
				return { content: { path: "dir/a.txt" }, commit: { sha: "abc" } };
			});

		const req = makeUploadRequest({
			fields: {
				token: "tk",
				owner: "octocat",
				repo: "myrepo",
				path: "dir/",
			},
		});
		const ctx = createExecutionContext();
		const res = await worker.fetch(req, env, ctx);
		await waitOnExecutionContext(ctx);
		expect(res.status).toBe(200);
		const body = (await res.json()) as Record<string, unknown>;
		expect(body.ok).toBe(true);
		expect(body.updated).toBe(false);
		expect(body.path).toBe("dir/a.txt");
	});

	it("overwrite=false + existing file -> 409", async () => {
		const pool = fetchMock.get("https://api.github.com");
		pool.intercept({ path: "/repos/o/r", method: "GET" }).reply(200, {});
		pool
			.intercept({ path: "/repos/o/r/contents/x.txt", method: "GET" })
			.reply(200, { type: "file", sha: "deadbeef" });

		const req = makeUploadRequest({
			fields: {
				token: "tk",
				owner: "o",
				repo: "r",
				path: "x.txt",
				overwrite: "false",
			},
		});
		const ctx = createExecutionContext();
		const res = await worker.fetch(req, env, ctx);
		await waitOnExecutionContext(ctx);
		expect(res.status).toBe(409);
	});

	it("auto creates repo when missing and createRepo=true", async () => {
		const pool = fetchMock.get("https://api.github.com");
		pool.intercept({ path: "/repos/o/new", method: "GET" }).reply(404, {});
		pool.intercept({ path: "/user/repos", method: "POST" }).reply(201, (opts) => {
			const body = JSON.parse(opts.body as string);
			expect(body.name).toBe("new");
			expect(body.private).toBe(true);
			expect(body.auto_init).toBe(true);
			return { name: "new" };
		});
		pool
			.intercept({ path: "/repos/o/new/contents/a.txt", method: "PUT" })
			.reply(201, { content: { path: "a.txt" } });

		const req = makeUploadRequest({
			fields: { token: "tk", owner: "o", repo: "new", path: "a.txt" },
		});
		const ctx = createExecutionContext();
		const res = await worker.fetch(req, env, ctx);
		await waitOnExecutionContext(ctx);
		expect(res.status).toBe(200);
		expect(((await res.json()) as { createdRepo: boolean }).createdRepo).toBe(true);
	});

	it("missing repo + createRepo=false -> 404", async () => {
		const pool = fetchMock.get("https://api.github.com");
		pool.intercept({ path: "/repos/o/none", method: "GET" }).reply(404, {});

		const req = makeUploadRequest({
			fields: {
				token: "tk",
				owner: "o",
				repo: "none",
				path: "a.txt",
				createRepo: "false",
			},
		});
		const ctx = createExecutionContext();
		const res = await worker.fetch(req, env, ctx);
		await waitOnExecutionContext(ctx);
		expect(res.status).toBe(404);
	});

	it("returns jsdelivr links + commit sha on success", async () => {
		const pool = fetchMock.get("https://api.github.com");
		pool.intercept({ path: "/repos/o/r", method: "GET" }).reply(200, {});
		pool
			.intercept({ path: "/repos/o/r/contents/dir/sub/a.txt", method: "GET" })
			.reply(404, {});
		pool
			.intercept({ path: "/repos/o/r/contents/dir/sub/a.txt", method: "PUT" })
			.reply(201, {
				content: {
					path: "dir/sub/a.txt",
					url: "https://api.github.com/repos/o/r/contents/dir/sub/a.txt?ref=main",
				},
				commit: { sha: "deadbeefcafe" },
			});

		const req = makeUploadRequest({
			fields: { token: "tk", owner: "o", repo: "r", path: "dir/sub/a.txt" },
		});
		const ctx = createExecutionContext();
		const res = await worker.fetch(req, env, ctx);
		await waitOnExecutionContext(ctx);
		expect(res.status).toBe(200);
		const body = (await res.json()) as {
			commitSha: string;
			branch: string;
			links: {
				raw: string;
				jsdelivr: string;
				jsdelivrCommit: string;
				jsdelivrLatest: string;
				githubBlob: string;
			};
		};
		expect(body.commitSha).toBe("deadbeefcafe");
		expect(body.branch).toBe("main");
		expect(body.links.jsdelivr).toBe(
			"https://cdn.jsdelivr.net/gh/o/r@main/dir/sub/a.txt",
		);
		expect(body.links.jsdelivrCommit).toBe(
			"https://cdn.jsdelivr.net/gh/o/r@deadbeefcafe/dir/sub/a.txt",
		);
		expect(body.links.jsdelivrLatest).toBe(
			"https://cdn.jsdelivr.net/gh/o/r/dir/sub/a.txt",
		);
		expect(body.links.raw).toBe(
			"https://raw.githubusercontent.com/o/r/main/dir/sub/a.txt",
		);
		expect(body.links.githubBlob).toBe(
			"https://github.com/o/r/blob/main/dir/sub/a.txt",
		);
	});

	it("parent-is-file 409 -> structured error with conflictAncestor", async () => {
		const pool = fetchMock.get("https://api.github.com");
		pool.intercept({ path: "/repos/o/r", method: "GET" }).reply(200, {});
		pool
			.intercept({ path: "/repos/o/r/contents/foo/bar.txt", method: "GET" })
			.reply(404, {});
		pool
			.intercept({ path: "/repos/o/r/contents/foo/bar.txt", method: "PUT" })
			.reply(409, {
				message:
					"Sorry, a file exists where you’re trying to create a subdirectory. Choose a new path and try again.",
				status: "409",
			});
		// findFileTypeAncestor 会去看 "foo"，命中文件
		pool
			.intercept({ path: "/repos/o/r/contents/foo", method: "GET" })
			.reply(200, { type: "file", path: "foo" });

		const req = makeUploadRequest({
			fields: { token: "tk", owner: "o", repo: "r", path: "foo/bar.txt" },
		});
		const ctx = createExecutionContext();
		const res = await worker.fetch(req, env, ctx);
		await waitOnExecutionContext(ctx);
		expect(res.status).toBe(409);
		const body = (await res.json()) as {
			error: string;
			conflictAncestor?: string;
			reason?: string;
		};
		expect(body.error).toMatch(/conflicts/);
		expect(body.conflictAncestor).toBe("foo");
		expect(body.reason).toMatch(/autoRename|换一个 path/);
	});
});
