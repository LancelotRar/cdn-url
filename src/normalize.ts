import type {
  ArchiveTarget,
  ErrorType,
  NormalizedTarget,
  ReleaseAssetTarget,
} from "./types";

/** 归一化结果：要么是可以构造加速地址的源，要么是一条拒绝原因。 */
export type Normalized = NormalizedTarget | { kind: "error"; error: ErrorType };

/**
 * 归一化目标的稳定标识，用于等价判定：标识相同即视为同一条源。
 * 仓库单文件用 `{owner, repo, ref, path}` 四元组，gist 用 `{user, gistId, file}`；
 * 两者都不含查询串，否则同一文件换个 token 就会被误判为不同源。
 * release 资产与归档包没有更简的标识，取其归一化后的原始地址。
 */
export function identityOf(target: NormalizedTarget): string {
  if (target.kind === "repo-file") {
    return `repo-file:${target.owner}/${target.repo}/${target.ref}/${target.path}`;
  }
  if (target.kind === "gist") {
    return `gist:${target.user}/${target.gistId}/${target.file}`;
  }
  return `${target.kind}:${target.directUrl}`;
}

/**
 * 行首短标识：只放能定位到文件的最短信息，完整源地址仍保留在行上。
 * 仓库单文件 `owner/repo@ref/path`、gist `gist @user/id/file`、
 * release 资产 `tag/file`、归档包 `repo@ref.zip`。
 * 不复原 `directUrl` 的段下标：归档包的 ref 可能含斜杠，只能靠归一化时留下的片段。
 */
export function labelOf(target: NormalizedTarget): string {
  if (target.kind === "repo-file") {
    return `${target.owner}/${target.repo}@${target.ref}/${target.path}`;
  }
  if (target.kind === "gist") {
    return `gist @${target.user}/${target.gistId}/${target.file}`;
  }
  if (target.kind === "release-asset") {
    return `${target.tag}/${target.file}`;
  }
  return `${target.repo}@${target.ref}.zip`;
}

const RAW_HOST = "raw.githubusercontent.com";
const GIST_HOST = "gist.github.com";
const GIST_RAW_HOST = "gist.githubusercontent.com";
const GITHUB_HOSTS = new Set([RAW_HOST, "github.com", GIST_HOST, GIST_RAW_HOST]);

function rejected(error: ErrorType): Normalized {
  return { kind: "error", error };
}

/** 路径段：丢掉空段，容忍尾斜杠。 */
function segmentsOf(url: URL): string[] {
  return url.pathname.split("/").filter((segment) => segment.length > 0);
}

/**
 * 取路径的前 `count` 段。段数不足时返回 null，调用方统一按 unrecognized 拒绝，
 * 这样各处只需判断一次 null，而不是逐段比较 undefined。
 */
function leadingSegments(segments: readonly string[], count: number): string[] | null {
  return segments.length < count ? null : segments.slice(0, count);
}

/**
 * 清洗查询串：丢弃 `?raw=true`，其余查询串按原样保留（含 `?`）。
 */
function cleanQuery(url: URL): string {
  const pairs = url.search.replace(/^\?/, "").split("&");
  const kept = pairs.filter((pair) => pair.length > 0 && pair.toLowerCase() !== "raw=true");
  return kept.length === 0 ? "" : `?${kept.join("&")}`;
}

/**
 * 把一条源地址归一化成直链或拒绝原因。
 * 拒绝判定顺序是硬约束：`api.github.com`、`codeload.github.com` 先于「非 GitHub 域名」。
 */
export function normalize(source: string): Normalized {
  let url: URL;
  try {
    url = new URL(source);
  } catch {
    return rejected("unrecognized");
  }

  const host = url.hostname.toLowerCase();
  if (host === "api.github.com") {
    return rejected("api-host");
  }
  if (host === "codeload.github.com") {
    return rejected("codeload-host");
  }
  if (!GITHUB_HOSTS.has(host)) {
    return rejected("non-github");
  }

  if (host === RAW_HOST) {
    return normalizeRawFile(url);
  }
  if (host === GIST_RAW_HOST) {
    return normalizeGistRaw(url);
  }
  if (host === GIST_HOST) {
    return normalizeGistPage(url);
  }

  return normalizeGitHubPage(url);
}

/**
 * `raw.githubusercontent.com/{owner}/{repo}/{ref}/{path}` → 四元组。
 * 带 `refs/heads/` 或 `refs/tags/` 前缀时剥掉前缀，只保留其后的 ref 名。
 */
function normalizeRawFile(url: URL): Normalized {
  const segments = segmentsOf(url);
  const head = leadingSegments(segments, 4);
  if (head === null) {
    return rejected("unrecognized");
  }

  const [owner, repo] = head;
  return repoFileTarget(owner, repo, segments.slice(2), url);
}

/**
 * 由 `{owner, repo}` 与其后的路径段构造仓库单文件目标。
 * 剩余的路径段里，开头可能是 ref，也可能先是 `refs/heads/` 或 `refs/tags/`。
 */
function repoFileTarget(
  owner: string,
  repo: string,
  rest: string[],
  url: URL,
): Normalized {
  let refIndex = 0;
  if (rest[0] === "refs" && (rest[1] === "heads" || rest[1] === "tags")) {
    refIndex = 2;
  }

  const ref = rest[refIndex];
  const path = rest.slice(refIndex + 1).join("/");
  if (ref === undefined || path.length === 0) {
    return rejected("unrecognized");
  }

  const query = cleanQuery(url);
  return {
    kind: "repo-file",
    owner,
    repo,
    ref,
    path,
    directUrl: `https://${RAW_HOST}/${owner}/${repo}/${ref}/${path}${query}`,
    query,
  };
}

/**
 * `github.com/...` 的浏览页地址。
 * `blob`、旧式 `/raw/` 归化成仓库单文件；release 资产与归档包透传原地址；
 * `tree` 目录页、仓库首页与无法识别的形状各给一条独立拒绝原因。
 */
function normalizeGitHubPage(url: URL): Normalized {
  const segments = segmentsOf(url);
  const head = leadingSegments(segments, 2);
  if (head === null) {
    return rejected("unrecognized");
  }

  const [owner, repo] = head;
  const kind = segments[2];

  if (segments.length === 2) {
    return rejected("repo-home");
  }

  if (kind === "tree") {
    return rejected("tree-directory");
  }

  if (kind === "blob" || kind === "raw") {
    return repoFileTarget(owner, repo, segments.slice(3), url);
  }

  if (kind === "releases" && segments[3] === "download") {
    const tag = segments[4];
    const file = segments.slice(5).join("/");
    if (tag === undefined || file.length === 0) {
      return rejected("unrecognized");
    }
    return releaseAssetTarget(tag, file, segments, url);
  }

  if (kind === "archive" && segments[3] === "refs") {
    const refKind = segments[4];
    const fileName = segments.slice(5).join("/");
    if ((refKind !== "heads" && refKind !== "tags") || !fileName.endsWith(".zip")) {
      return rejected("unrecognized");
    }
    // ref 可能含斜杠（`feature/x.zip`），因此从完整文件名剥掉后缀，不能只取最后一段。
    return archiveTarget(repo, fileName.slice(0, -".zip".length), segments, url);
  }

  return rejected("unrecognized");
}

/** 透传地址：只清洗查询串，路径按原样重建。 */
function passthroughUrl(segments: readonly string[], url: URL): string {
  return `https://github.com/${segments.join("/")}${cleanQuery(url)}`;
}

/** release 资产：`tag`/`file` 同时用于透传地址与 `tag/file` 行标识。 */
function releaseAssetTarget(
  tag: string,
  file: string,
  segments: readonly string[],
  url: URL,
): ReleaseAssetTarget {
  return { kind: "release-asset", directUrl: passthroughUrl(segments, url), tag, file };
}

/** 归档包：`repo` 与完整 `ref` 用于 `repo@ref.zip` 行标识。 */
function archiveTarget(
  repo: string,
  ref: string,
  segments: readonly string[],
  url: URL,
): ArchiveTarget {
  return { kind: "archive", directUrl: passthroughUrl(segments, url), repo, ref };
}

/**
 * `gist.githubusercontent.com/{user}/{id}/raw[/{revision}]/{file}` → gist 标识。
 * 文件名必填，revision 丢弃；文件名规则集中在 `gistTarget`。
 */
function normalizeGistRaw(url: URL): Normalized {
  const segments = segmentsOf(url);
  const head = leadingSegments(segments, 3);
  if (head === null) {
    return rejected("unrecognized");
  }

  const [user, gistId, raw] = head;
  if (raw !== "raw") {
    return rejected("unrecognized");
  }

  return gistTarget(user, gistId, segments.slice(3), url);
}

/**
 * `gist.github.com/{user}/{id}[/{revision}][/raw[...]]` → gist 标识。
 * 页面地址（不含 `/raw/{file}`）没有文件名，一律按 `gist-no-file` 拒绝；
 * `.../raw[...]` 与直链宿主同义，交给同一套文件名规则。
 */
function normalizeGistPage(url: URL): Normalized {
  const segments = segmentsOf(url);
  const head = leadingSegments(segments, 2);
  if (head === null) {
    return rejected("unrecognized");
  }

  const [user, gistId] = head;
  if (segments[2] !== "raw") {
    return rejected("gist-no-file");
  }

  return gistTarget(user, gistId, segments.slice(3), url);
}

/**
 * gist 的文件名段：`{file}` 或 `{revision}/{file}`，取最后一段为文件名。
 * revision 只用于定位历史版本，产物一律指向该文件的最新版，因此丢弃。
 * 没有文件名时无法离线判断 gist 有几个文件，静默取第一个会拿错文件，
 * 因此按 `gist-no-file` 拒绝（见 ADR-0003）；三段以上不是已知形态。
 */
function gistTarget(user: string, gistId: string, rest: readonly string[], url: URL): Normalized {
  if (rest.length === 0) {
    return rejected("gist-no-file");
  }
  if (rest.length > 2) {
    return rejected("unrecognized");
  }

  const file = rest[rest.length - 1];
  const query = cleanQuery(url);
  return {
    kind: "gist",
    user,
    gistId,
    file,
    directUrl: `https://${GIST_RAW_HOST}/${user}/${gistId}/raw/${file}${query}`,
  };
}
