// Spawn plan for shell commands. A sandbox-wrapped command is a POSIX shell line (bubblewrap/srt
// on POSIX, or bubblewrap inside WSL2 on Windows); an unwrapped shell command runs natively.
import { PRODUCT } from "@vanr/product";

export interface ShellSpawn {
  file: string;
  args: string[];
  detached: boolean;
}

export function wrappedShellSpawn(command: string, platform: NodeJS.Platform = process.platform): ShellSpawn {
  if (platform === "win32") {
    const wsl = process.env[`${PRODUCT.slug.toUpperCase()}_RUNNER_WSL`] || "wsl.exe";
    return { file: wsl, args: ["-e", "sh", "-c", command], detached: false };
  }
  return { file: "/bin/sh", args: ["-c", command], detached: true };
}

export function rawShellSpawn(command: string, platform: NodeJS.Platform = process.platform): ShellSpawn {
  if (platform === "win32") {
    return {
      file: process.env.ComSpec || "cmd.exe",
      args: ["/d", "/s", "/c", command],
      detached: false,
    };
  }
  return { file: "/bin/sh", args: ["-c", command], detached: true };
}
