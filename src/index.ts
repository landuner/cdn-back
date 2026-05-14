/**
 * GitHub Upload Worker
 *
 * 接口：
 *   POST /upload   multipart/form-data
 *
 * form 字段（除 file 外都可选，留空则用环境默认值）：
 *   file        必填，要上传的文件（二进制）
 *   token       覆盖默认 GITHUB_TOKEN
 *   owner       覆盖默认 GITHUB_OWNER（用户名或组织名）
 *   repo        覆盖默认 GITHUB_REPO
 *   path        仓库内的路径（含文件名）；若仅给目录则拼接 file 的 filename；
 *               不传则使用 GITHUB_DEFAULT_PATH 或 file.filename
 *   branch      目标分支，不传则用仓库默认分支
 *   message     commit message，默认 "upload via worker"
 *   overwrite   "true"/"false"，默认 true
 *   createRepo  "true"/"false"，仓库不存在时是否自动创建，默认 true
 *   private     "true"/"false"，自动建仓时的可见性，默认 true
 *   isOrg       "true"/"false"，自动建仓时 owner 是否为 organization，默认 false
 *
 * 鉴权（可选）：
 *   若设置了 secret AUTH_KEY，则请求必须带 Authorization: Bearer <AUTH_KEY>
 *   未设置则不校验。
 */

interface UploadParams {
	token: string;
	owner: string;
	repo: string;
	path: string;
	branch?: string;
	message: string;
	overwrite: boolean;
	createRepo: boolean;
	isPrivate: boolean;
	isOrg: boolean;
	autoRename: boolean;
	contentBase64: string;
}

const GITHUB_API = "https://api.github.com";
const UA = "cf-worker-git-uploader";

function json(data: unknown, status = 200, extraHeaders?: HeadersInit): Response {
	return new Response(JSON.stringify(data), {
		status,
		headers: {
			"content-type": "application/json; charset=utf-8",
			...extraHeaders,
		},
	});
}

function parseBool(v: unknown, def: boolean): boolean {
	if (v == null) return def;
	if (typeof v !== "string") return def;
	const s = v.trim().toLowerCase();
	if (s === "") return def;
	return s === "1" || s === "true" || s === "yes" || s === "y";
}

function getStr(fd: FormData, key: string): string | undefined {
	const v = fd.get(key);
	if (v == null) return undefined;
	if (typeof v !== "string") return undefined;
	const s = v.trim();
	return s === "" ? undefined : s;
}

/** env 里的字符串变量：空串也视为未配置 */
function envStr(v: string | undefined): string | undefined {
	if (v == null) return undefined;
	const s = v.trim();
	return s === "" ? undefined : s;
}

/** ArrayBuffer -> base64（按 0x8000 分块避免栈溢出） */
function arrayBufferToBase64(buf: ArrayBuffer): string {
	const bytes = new Uint8Array(buf);
	const CHUNK = 0x8000;
	let bin = "";
	for (let i = 0; i < bytes.length; i += CHUNK) {
		const sub = bytes.subarray(i, i + CHUNK);
		bin += String.fromCharCode(...sub);
	}
	return btoa(bin);
}

function ghHeaders(token: string): HeadersInit {
	return {
		Authorization: `Bearer ${token}`,
		Accept: "application/vnd.github+json",
		"X-GitHub-Api-Version": "2022-11-28",
		"User-Agent": UA,
	};
}

async function ghFetch(
	path: string,
	init: RequestInit & { token: string },
): Promise<Response> {
	const { token, headers, ...rest } = init;
	return fetch(`${GITHUB_API}${path}`, {
		...rest,
		headers: {
			...ghHeaders(token),
			...(headers || {}),
		},
	});
}

/** 仓库存在性检查 */
async function repoExists(token: string, owner: string, repo: string): Promise<boolean> {
	const res = await ghFetch(`/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}`, {
		method: "GET",
		token,
	});
	if (res.status === 200) return true;
	if (res.status === 404) return false;
	const body = await res.text();
	throw new GhError(`check repo failed: ${res.status} ${body}`, res.status);
}

/** 创建仓库；isOrg=true 时在组织 owner 下创建 */
async function createRepo(
	token: string,
	owner: string,
	repo: string,
	isPrivate: boolean,
	isOrg: boolean,
): Promise<void> {
	const path = isOrg ? `/orgs/${encodeURIComponent(owner)}/repos` : `/user/repos`;
	const res = await ghFetch(path, {
		method: "POST",
		token,
		headers: { "content-type": "application/json" },
		body: JSON.stringify({
			name: repo,
			private: isPrivate,
			auto_init: true, // 自动初始化，保证有默认分支可写入
		}),
	});
	if (res.status === 201) return;
	const body = await res.text();
	throw new GhError(`create repo failed: ${res.status} ${body}`, res.status);
}

/** 取已有文件的 sha；不存在返回 undefined */
async function getFileSha(
	token: string,
	owner: string,
	repo: string,
	path: string,
	branch?: string,
): Promise<string | undefined> {
	const qs = branch ? `?ref=${encodeURIComponent(branch)}` : "";
	const res = await ghFetch(
		`/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/contents/${encodePath(path)}${qs}`,
		{ method: "GET", token },
	);
	if (res.status === 404) return undefined;
	if (!res.ok) {
		const body = await res.text();
		throw new GhError(`get file sha failed: ${res.status} ${body}`, res.status);
	}
	const data = (await res.json()) as { sha?: string; type?: string };
	if (data.type && data.type !== "file") {
		throw new GhError(`path exists but is not a file (type=${data.type})`, 409);
	}
	return data.sha;
}

/** PUT contents 上传/更新文件 */
async function putContents(
	token: string,
	owner: string,
	repo: string,
	path: string,
	contentBase64: string,
	message: string,
	branch?: string,
	sha?: string,
): Promise<unknown> {
	const body: Record<string, unknown> = {
		message,
		content: contentBase64,
	};
	if (branch) body.branch = branch;
	if (sha) body.sha = sha;

	const res = await ghFetch(
		`/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/contents/${encodePath(path)}`,
		{
			method: "PUT",
			token,
			headers: { "content-type": "application/json" },
			body: JSON.stringify(body),
		},
	);
	if (!res.ok) {
		const text = await res.text();
		// 尝试解析 GitHub 的结构化错误
		let detail: unknown = text;
		try {
			detail = JSON.parse(text);
		} catch {
			/* keep text */
		}
		throw new GhError(`upload failed: ${res.status} ${text}`, res.status, detail);
	}
	return res.json();
}

/** 仓库路径里每段都要 encodeURIComponent，但保留 "/" */
function encodePath(p: string): string {
	return p
		.split("/")
		.filter((s) => s.length > 0)
		.map(encodeURIComponent)
		.join("/");
}

/** 判断 GhError 是否是 GitHub "父段是文件，无法建子目录" 的 409 */
function isParentIsFileConflict(err: GhError): boolean {
	if (err.status !== 409) return false;
	const d = err.detail as { message?: string } | undefined;
	const msg = (d?.message ?? err.message ?? "").toLowerCase();
	// GitHub 文案：
	//   "Sorry, a file exists where you're trying to create a subdirectory."
	return msg.includes("a file exists where you") || msg.includes("create a subdirectory");
}

/** 给路径里的"文件名"段加后缀（保留扩展名）：a/b/c.png -> a/b/c-<suffix>.png */
function appendSuffixToBasename(path: string, suffix: string): string {
	const segs = path.split("/").filter(Boolean);
	if (segs.length === 0) return path;
	const last = segs[segs.length - 1];
	const dot = last.lastIndexOf(".");
	const renamed =
		dot > 0 ? `${last.slice(0, dot)}-${suffix}${last.slice(dot)}` : `${last}-${suffix}`;
	segs[segs.length - 1] = renamed;
	return segs.join("/");
}

/** 从 PUT contents 返回结果里抽取 commit sha 和实际写入的分支 */
function extractCommitInfo(result: unknown): { commitSha?: string; branch?: string } {
	if (!result || typeof result !== "object") return {};
	const r = result as { commit?: { sha?: string }; content?: { url?: string } };
	const commitSha = r.commit?.sha;
	// content.url 形如 https://api.github.com/repos/o/r/contents/path?ref=branch
	let branch: string | undefined;
	const u = r.content?.url;
	if (typeof u === "string") {
		try {
			branch = new URL(u).searchParams.get("ref") ?? undefined;
		} catch {
			/* ignore */
		}
	}
	return { commitSha, branch };
}

/** 构造各种公网访问链接（仅对 public 仓库有效） */
function buildLinks(opts: {
	owner: string;
	repo: string;
	path: string;
	branch?: string;
	commitSha?: string;
}) {
	const { owner, repo, path, branch, commitSha } = opts;
	const ep = encodePath(path);
	const o = encodeURIComponent(owner);
	const r = encodeURIComponent(repo);
	const links: {
		raw?: string;
		jsdelivr?: string;
		jsdelivrCommit?: string;
		jsdelivrLatest: string;
		githubBlob?: string;
	} = {
		// 不带 @version，jsDelivr 默认取默认分支最新版（12h CDN 缓存）
		jsdelivrLatest: `https://cdn.jsdelivr.net/gh/${o}/${r}/${ep}`,
	};
	if (branch) {
		links.raw = `https://raw.githubusercontent.com/${o}/${r}/${encodeURIComponent(branch)}/${ep}`;
		links.jsdelivr = `https://cdn.jsdelivr.net/gh/${o}/${r}@${encodeURIComponent(branch)}/${ep}`;
		links.githubBlob = `https://github.com/${o}/${r}/blob/${encodeURIComponent(branch)}/${ep}`;
	}
	if (commitSha) {
		// 用 commit sha 锁定，永久不变，最适合做 CDN
		links.jsdelivrCommit = `https://cdn.jsdelivr.net/gh/${o}/${r}@${commitSha}/${ep}`;
	}
	return links;
}

/** 规范化 path：
 * - 去掉首尾 "/"
 * - 若以 "/" 结尾或不含文件名，则拼接 fallbackName
 */
function normalizePath(rawPath: string | undefined, fallbackName: string | undefined): string {
	let p = (rawPath ?? "").replace(/^\/+|\/+$/g, "");
	const looksLikeDir = !p || rawPath?.endsWith("/");
	if (looksLikeDir) {
		const name = (fallbackName ?? "").replace(/^\/+|\/+$/g, "");
		if (!name) throw new BadRequest("path is required (or upload a file with a filename)");
		p = p ? `${p}/${name}` : name;
	}
	return p;
}

class BadRequest extends Error {}
class Unauthorized extends Error {}
class GhError extends Error {
	constructor(message: string, public status: number, public detail?: unknown) {
		super(message);
	}
}

/** 在仓库里逐段向上查父路径，返回第一个"以文件形式存在"的父段（例如 "a/b/c.png" 里 "a/b" 实际是个文件） */
async function findFileTypeAncestor(
	token: string,
	owner: string,
	repo: string,
	path: string,
	branch?: string,
): Promise<string | undefined> {
	const segs = path.split("/").filter(Boolean);
	if (segs.length <= 1) return undefined;
	const qs = branch ? `?ref=${encodeURIComponent(branch)}` : "";
	// 从最深的父段开始检查，命中即返回
	for (let i = segs.length - 1; i >= 1; i--) {
		const ancestor = segs.slice(0, i).join("/");
		const res = await ghFetch(
			`/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/contents/${encodePath(ancestor)}${qs}`,
			{ method: "GET", token },
		);
		if (res.status === 404) continue;
		if (!res.ok) return undefined; // 其它错误不阻断主流程
		const data = (await res.json().catch(() => null)) as { type?: string } | null;
		if (data?.type === "file") return ancestor;
		// dir / symlink / submodule 都不是冲突源
		if (data?.type === "dir") return undefined; // 父段是目录就 OK，再往上更不会冲突
	}
	return undefined;
}

function checkAuth(request: Request, env: Env): void {
	const key = (env as { AUTH_KEY?: string }).AUTH_KEY;
	if (!key) return; // 未配置 AUTH_KEY -> 放行
	const auth = request.headers.get("authorization") || "";
	const m = auth.match(/^Bearer\s+(.+)$/i);
	if (!m || m[1] !== key) {
		throw new Unauthorized("invalid or missing Authorization");
	}
}

async function parseUpload(request: Request, env: Env): Promise<UploadParams> {
	const ct = request.headers.get("content-type") || "";
	if (!ct.toLowerCase().includes("multipart/form-data")) {
		throw new BadRequest("Content-Type must be multipart/form-data");
	}

	const fd = await request.formData();

	const fileEntry = fd.get("file");
	if (!fileEntry || typeof fileEntry === "string") {
		throw new BadRequest("missing form field 'file'");
	}
	const file = fileEntry as File;

	const e = env as {
		GITHUB_TOKEN?: string;
		GITHUB_OWNER?: string;
		GITHUB_REPO?: string;
		GITHUB_DEFAULT_PATH?: string;
		GITHUB_DEFAULT_BRANCH?: string;
	};

	const token = getStr(fd, "token") ?? envStr(e.GITHUB_TOKEN);
	const owner = getStr(fd, "owner") ?? envStr(e.GITHUB_OWNER);
	const repo = getStr(fd, "repo") ?? envStr(e.GITHUB_REPO);
	const branch = getStr(fd, "branch") ?? envStr(e.GITHUB_DEFAULT_BRANCH);
	const rawPath = getStr(fd, "path") ?? envStr(e.GITHUB_DEFAULT_PATH);
	const message = getStr(fd, "message") ?? "upload via worker";

	if (!token) throw new BadRequest("missing 'token' (and no GITHUB_TOKEN configured)");
	if (!owner) throw new BadRequest("missing 'owner' (and no GITHUB_OWNER configured)");
	if (!repo) throw new BadRequest("missing 'repo' (and no GITHUB_REPO configured)");

	const path = normalizePath(rawPath, file.name);

	const overwrite = parseBool(fd.get("overwrite"), true);
	const createRepo = parseBool(fd.get("createRepo"), true);
	const isPrivate = parseBool(fd.get("private"), true);
	const isOrg = parseBool(fd.get("isOrg"), false);
	const autoRename = parseBool(fd.get("autoRename"), false);

	const buf = await file.arrayBuffer();
	const contentBase64 = arrayBufferToBase64(buf);

	return {
		token,
		owner,
		repo,
		path,
		branch,
		message,
		overwrite,
		createRepo,
		isPrivate,
		isOrg,
		autoRename,
		contentBase64,
	};
}

async function handleUpload(request: Request, env: Env): Promise<Response> {
	checkAuth(request, env);
	const p = await parseUpload(request, env);

	// 1. 仓库存在性
	const exists = await repoExists(p.token, p.owner, p.repo);
	let createdRepo = false;
	if (!exists) {
		if (!p.createRepo) {
			return json({ error: `repo ${p.owner}/${p.repo} not found` }, 404);
		}
		await createRepo(p.token, p.owner, p.repo, p.isPrivate, p.isOrg);
		createdRepo = true;
	}

	// 2. 已有文件 sha（覆盖时需要）
	let sha: string | undefined;
	if (!createdRepo) {
		sha = await getFileSha(p.token, p.owner, p.repo, p.path, p.branch);
		if (sha && !p.overwrite) {
			return json(
				{ error: "file already exists", path: p.path, sha },
				409,
			);
		}
	}

	// 3. PUT contents（带"父段是文件" 409 处理）
	let finalPath = p.path;
	let renamed = false;
	let result: unknown;
	try {
		result = await putContents(
			p.token,
			p.owner,
			p.repo,
			finalPath,
			p.contentBase64,
			p.message,
			p.branch,
			sha,
		);
	} catch (err) {
		if (err instanceof GhError && isParentIsFileConflict(err)) {
			// 找出冲突的父段，给用户清楚的反馈
			const conflictAncestor = await findFileTypeAncestor(
				p.token,
				p.owner,
				p.repo,
				finalPath,
				p.branch,
			);

			if (p.autoRename) {
				// 把文件名加时间戳后缀重试一次（不动父路径，因为父路径冲突重命名也救不了）
				// 实际可救的是"path 末段已是文件 + 用户又传了同名作为目录"的边界情况，比如 path 末尾以 / 结尾
				// 但 GitHub 这条 409 只在父段冲突时触发，所以重命名 basename 通常无效
				// 我们仍然兜底重试一次，命中率不一定高，但比直接报错友好
				const ts = new Date().toISOString().replace(/[:.]/g, "-");
				finalPath = appendSuffixToBasename(finalPath, ts);
				try {
					result = await putContents(
						p.token,
						p.owner,
						p.repo,
						finalPath,
						p.contentBase64,
						p.message,
						p.branch,
						undefined, // 新路径不复用 sha
					);
					renamed = true;
				} catch (err2) {
					// 重试还是不行，把更详细的报错抛出
					return json(
						{
							error: "path conflicts with an existing file in the repo",
							reason:
								"GitHub 不允许在已存在的文件下创建子目录。请换一个 path（避开下面这一段路径）。",
							conflictAncestor,
							triedPath: finalPath,
							githubMessage:
								err2 instanceof GhError ? err2.detail ?? err2.message : String(err2),
						},
						409,
					);
				}
			} else {
				return json(
					{
						error: "path conflicts with an existing file in the repo",
						reason:
							"GitHub 不允许在已存在的文件下创建子目录。请换一个 path（避开下面这一段路径），或在请求里加 autoRename=true 让服务自动重命名重试。",
						conflictAncestor,
						attemptedPath: finalPath,
						githubMessage: err.detail ?? err.message,
					},
					409,
				);
			}
		} else {
			throw err;
		}
	}

	const { commitSha, branch: usedBranch } = extractCommitInfo(result);
	const effectiveBranch = p.branch ?? usedBranch;
	const links = buildLinks({
		owner: p.owner,
		repo: p.repo,
		path: finalPath,
		branch: effectiveBranch,
		commitSha,
	});

	return json({
		ok: true,
		createdRepo,
		updated: Boolean(sha),
		renamed,
		owner: p.owner,
		repo: p.repo,
		path: finalPath,
		branch: effectiveBranch,
		commitSha,
		// 注意：jsDelivr 仅服务公开仓库；私有仓库下面这些链接会 403
		links,
		github: result,
	});
}

export default {
	// 保留第三个 ctx 参数以匹配 ExportedHandlerFetchHandler 标准签名，
	// 否则 satisfies 会把 fetch 类型收窄成 2 参函数，导致测试调用 worker.fetch(req, env, ctx) 报 TS2554。
	async fetch(request, env, _ctx): Promise<Response> {
		const url = new URL(request.url);

		try {
			if (request.method === "GET" && (url.pathname === "/" || url.pathname === "/health")) {
				return json({ ok: true, service: "git-uploader" });
			}

			if (url.pathname === "/upload" && request.method === "POST") {
				return await handleUpload(request, env);
			}

			return json({ error: "not found" }, 404);
		} catch (err) {
			if (err instanceof Unauthorized) {
				return json({ error: err.message }, 401, {
					"www-authenticate": "Bearer",
				});
			}
			if (err instanceof BadRequest) {
				return json({ error: err.message }, 400);
			}
			if (err instanceof GhError) {
				return json({ error: err.message }, err.status >= 400 && err.status < 600 ? err.status : 502);
			}
			const msg = err instanceof Error ? err.message : String(err);
			return json({ error: `internal error: ${msg}` }, 500);
		}
	},
} satisfies ExportedHandler<Env>;
