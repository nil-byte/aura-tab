import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { afterEach, describe, expect, it } from "vitest";

const tempDirs = [];

function makeTempDir(prefix) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function makeExecutable(filePath, content) {
  fs.writeFileSync(filePath, content, "utf8");
  fs.chmodSync(filePath, 0o755);
}

function stripAnsi(text) {
  return text.replace(/\x1B\[[0-9;]*m/g, "");
}

afterEach(() => {
  for (const dir of tempDirs.splice(0)) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe("build_safari.sh", () => {
  it("surfaces build failure and preserves the unfiltered log path", () => {
    const binDir = makeTempDir("aura-tab-build-bin-");
    const projectDir = makeTempDir("aura-tab-build-project-");
    const scriptsDir = path.join(projectDir, "tools");
    const safariProjectDir = path.join(
      projectDir,
      "safari",
      "AuraTabSafari",
      "Aura Tab",
      "Aura Tab.xcodeproj",
    );

    fs.mkdirSync(scriptsDir, { recursive: true });
    fs.mkdirSync(safariProjectDir, { recursive: true });

    fs.copyFileSync(
      path.join(process.cwd(), "tools", "build_safari.sh"),
      path.join(scriptsDir, "build_safari.sh"),
    );
    // dist/safari is produced by tools/build.mjs; stub it so only the Xcode stage is exercised.
    fs.writeFileSync(path.join(scriptsDir, "build.mjs"), "", "utf8");
    fs.writeFileSync(
      path.join(projectDir, "manifest.safari.json"),
      JSON.stringify({ version: "3.5.0" }, null, 2),
      "utf8",
    );
    fs.writeFileSync(
      path.join(safariProjectDir, "project.pbxproj"),
      [
        "MARKETING_VERSION = 1.0;",
        "CURRENT_PROJECT_VERSION = 1;",
      ].join("\n"),
      "utf8",
    );

    makeExecutable(
      path.join(binDir, "xcodebuild"),
      [
        "#!/bin/bash",
        "echo 'AFPreferences _languageCodeWithFallback noisy line'",
        "echo 'CompileSwift failed: actual build failure'",
        "exit 1",
      ].join("\n"),
    );

    const result = spawnSync(
      "bash",
      [path.join(scriptsDir, "build_safari.sh"), "--no-sync"],
      {
        cwd: projectDir,
        encoding: "utf8",
        env: {
          ...process.env,
          PATH: `${binDir}:${process.env.PATH || ""}`,
        },
      },
    );
    const stdout = stripAnsi(result.stdout);

    expect(result.status).toBe(1);
    expect(stdout).toContain("BUILD FAILED");
    expect(stdout).not.toContain(
      "AFPreferences _languageCodeWithFallback noisy line",
    );

    const logPathMatch = stdout.match(
      /full unfiltered log available for debugging at (\S+)/,
    );
    expect(logPathMatch).toBeTruthy();

    const buildLogPath = logPathMatch?.[1];
    expect(buildLogPath).toBeTruthy();
    expect(fs.existsSync(buildLogPath)).toBe(true);

    const buildLogContent = fs.readFileSync(buildLogPath, "utf8");
    expect(buildLogContent).toContain(
      "AFPreferences _languageCodeWithFallback noisy line",
    );
    expect(buildLogContent).toContain("CompileSwift failed: actual build failure");

    fs.unlinkSync(buildLogPath);
  });

  it("does not leave version bumps behind when the build fails", () => {
    const binDir = makeTempDir("aura-tab-build-bin-");
    const projectDir = makeTempDir("aura-tab-build-project-");
    const scriptsDir = path.join(projectDir, "tools");
    const safariProjectDir = path.join(
      projectDir,
      "safari",
      "AuraTabSafari",
      "Aura Tab",
      "Aura Tab.xcodeproj",
    );
    const pbxprojPath = path.join(safariProjectDir, "project.pbxproj");

    fs.mkdirSync(scriptsDir, { recursive: true });
    fs.mkdirSync(safariProjectDir, { recursive: true });

    fs.copyFileSync(
      path.join(process.cwd(), "tools", "build_safari.sh"),
      path.join(scriptsDir, "build_safari.sh"),
    );
    // dist/safari is produced by tools/build.mjs; stub it so only the Xcode stage is exercised.
    fs.writeFileSync(path.join(scriptsDir, "build.mjs"), "", "utf8");
    fs.writeFileSync(
      path.join(projectDir, "manifest.safari.json"),
      JSON.stringify({ version: "3.5.0" }, null, 2),
      "utf8",
    );
    fs.writeFileSync(
      pbxprojPath,
      [
        "MARKETING_VERSION = 1.0;",
        "CURRENT_PROJECT_VERSION = 1;",
      ].join("\n"),
      "utf8",
    );

    makeExecutable(
      path.join(binDir, "xcodebuild"),
      [
        "#!/bin/bash",
        "echo 'CompileSwift failed: actual build failure'",
        "exit 1",
      ].join("\n"),
    );

    const before = fs.readFileSync(pbxprojPath, "utf8");
    const result = spawnSync(
      "bash",
      [path.join(scriptsDir, "build_safari.sh")],
      {
        cwd: projectDir,
        encoding: "utf8",
        env: {
          ...process.env,
          PATH: `${binDir}:${process.env.PATH || ""}`,
        },
      },
    );
    const after = fs.readFileSync(pbxprojPath, "utf8");

    expect(result.status).toBe(1);
    expect(stripAnsi(result.stdout)).toContain("CompileSwift failed: actual build failure");
    expect(after).toBe(before);
  });
});
