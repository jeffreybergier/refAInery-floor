/** Configure native child tools without persisting GitHub credentials to disk.
 * Call once on coordinator authorization, before creating Pi sessions. Tests/viewers receive
 * no credentials. This is convenience wiring, not an agent security boundary.
 */
export function configureGitHubEnvironment(mode: "test" | "prod",
  env: NodeJS.ProcessEnv = process.env) {
  const token = env.GITHUB_TOKEN;
  delete env.GH_TOKEN;
  delete env.GITHUB_TOKEN;
  if (mode !== "prod") return;
  if (!token) throw new Error("Production runs require GITHUB_TOKEN");
  env.GH_TOKEN = token;
  env.GITHUB_TOKEN = token;
  // Native bash/git/gh inherit these settings. No token in argv or remote URLs.
  env.GIT_CONFIG_COUNT = "1";
  env.GIT_CONFIG_KEY_0 = "credential.https://github.com.helper";
  env.GIT_CONFIG_VALUE_0 = "!gh auth git-credential";
}
