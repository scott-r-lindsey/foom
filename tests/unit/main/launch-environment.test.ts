import { expect, test } from "vitest";
import { buildLaunchEnvironment } from "../../../src/main/launch-environment";

test("loopback joins NO_PROXY and no_proxy, keeping the user's entries, only with a proxy", () => {
  const proxied = buildLaunchEnvironment({
    layers: [[{ name: "NO_PROXY", value: ".corp, 10.0.0.0/8,localhost" }]],
    base: { HTTP_PROXY: "http://proxy:1", no_proxy: "internal" },
    windows: false,
  });
  expect(proxied.env["NO_PROXY"]).toBe("internal,.corp,10.0.0.0/8,localhost,127.0.0.1,::1");
  expect(proxied.env["no_proxy"]).toBe(proxied.env["NO_PROXY"]);
  const direct = buildLaunchEnvironment({ layers: [[{ name: "A", value: "1" }]], base: {} });
  expect(direct.env).toEqual({ A: "1" });
  // An empty agent value turns an inherited proxy off for that agent.
  const off = buildLaunchEnvironment({
    layers: [[{ name: "HTTPS_PROXY", value: "" }]],
    base: { HTTPS_PROXY: "http://proxy:1" },
    windows: false,
  });
  expect(off.env).toEqual({ HTTPS_PROXY: "" });
});

test("PATH layers only prepend, after Foom's directory; reserved variables win", () => {
  const { env, names } = buildLaunchEnvironment({
    layers: [[{ name: "PATH", value: "/global/a:/global/b" }], [{ name: "PATH", value: "/agent" }]],
    base: { PATH: "/usr/bin" },
    path: "/login/bin",
    pathFirst: "/foom/cli",
    foom: { FOOM_SESSION: "s" },
    windows: false,
  });
  expect(env["PATH"]).toBe("/foom/cli:/agent:/global/a:/global/b:/login/bin");
  expect(env["FOOM_SESSION"]).toBe("s");
  expect(names).toEqual(["PATH"]);
  expect(
    buildLaunchEnvironment({ layers: [], base: { PATH: "/usr/bin" }, path: "/login" }).env,
  ).toEqual({ PATH: "/login" });
});

test("launch validates every variable again", () => {
  for (const layer of [
    [{ name: "FOOM_TOKEN", value: "x" }],
    [{ name: "NODE_OPTIONS", value: "--require x" }],
    [{ name: "PATH", value: "relative" }],
    [{ name: "HTTPS_PROXY", value: "proxy:8080" }],
  ])
    expect(() => buildLaunchEnvironment({ layers: [layer], base: {}, windows: false })).toThrow();
});

test("Windows names are case-insensitive and reuse the inherited spelling", () => {
  const { env, names } = buildLaunchEnvironment({
    layers: [
      [
        { name: "https_proxy", value: "http://p:1" },
        { name: "PATH", value: "C:\\Tools" },
      ],
    ],
    base: { Path: "C:\\Windows", HTTPS_PROXY: "http://old:1", No_Proxy: "corp" },
    windows: true,
  });
  expect(env).toEqual({
    HTTPS_PROXY: "http://p:1",
    Path: "C:\\Tools;C:\\Windows",
    No_Proxy: "corp,localhost,127.0.0.1,::1",
  });
  expect(names).toEqual(["HTTPS_PROXY", "Path", "No_Proxy"]);
});
