import { plugin } from "bun";

const HEALTH_LOCK = /\.for\("update"\)/g;

plugin({
  name: "drop desk credential health FOR UPDATE lock",
  setup(build) {
    build.onLoad({ filter: /\/src\/desk\/health\.ts$/ }, async ({ path }) => {
      const source = await Bun.file(path).text();
      const found = source.match(HEALTH_LOCK)?.length ?? 0;
      if (found !== 1) {
        throw new Error(`drop-desk-health-probe-lock: expected 1 FOR UPDATE lock, found ${found}`);
      }
      console.error("drop-desk-health-probe-lock: desk credential health FOR UPDATE lock left out");
      return {
        contents: source.replace(HEALTH_LOCK, ""),
        loader: "ts",
      };
    });
  },
});
