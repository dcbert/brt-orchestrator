const SECRET_KEY = /^(.*_)?(email|account(_?(id|uuid))?|api_?key|secret|(access|refresh|auth|id)_?token|credential.*|organization.*|org_?(id|uuid)|rate_limit_info)$/i;
const SECRET_VALUE = /\b(sk-ant-[\w-]+|[\w.+-]+@[\w-]+\.[\w.-]+)/g;
const UID_PATH = /(\/run\/user\/|\/tmp\/claude-)\d+/g;
const TOML_PERSON = /\b((?:authors|maintainers) = \[\{ name = ")[^"]*/g;
const GITHUB_OWNER = /(github\.com\/)[\w-]+(?=\/)/g;

// Makes a recorded stream safe for a git repo: no home directory, no uid, no account data, no keys, no author names.
export function scrub(value: unknown, home: string): unknown {
  if (typeof value === "string") {
    return value
      .split(home)
      .join("/home/user")
      .split(home.replaceAll("/", "-"))
      .join("-home-user")
      .replace(SECRET_VALUE, "[scrubbed]")
      .replace(UID_PATH, "$14242")
      .replace(TOML_PERSON, "$1Jane Doe")
      .replace(GITHUB_OWNER, "$1example");
  }
  if (Array.isArray(value)) return value.map((item) => scrub(item, home));
  if (value && typeof value === "object") {
    const out: Record<string, unknown> = {};
    for (const [key, item] of Object.entries(value)) {
      if (SECRET_KEY.test(key)) continue;
      out[key] = scrub(item, home);
    }
    return out;
  }
  return value;
}
