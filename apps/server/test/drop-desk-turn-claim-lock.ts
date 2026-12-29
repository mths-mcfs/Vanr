import { plugin } from "bun";

const SKIP_LOCKED = /\.for\("update", \{ skipLocked: true \}\)/g;
const TURN_CLAIM_FENCE =
  /lockedTurn\.turn\.claimToken !== input\.turn\.claimToken \|\|\s*!lockedTurn\.leaseLive/g;

plugin({
  name: "drop desk turn claim lock and lease fence",
  setup(build) {
    build.onLoad({ filter: /\/src\/desk\/turns\.ts$/ }, async ({ path }) => {
      const source = await Bun.file(path).text();
      const found = source.match(SKIP_LOCKED)?.length ?? 0;
      if (found !== 1)
        throw new Error(`drop-desk-turn-claim-lock: expected 1 skipLocked claim lock, found ${found}`);
      console.error("drop-desk-turn-claim-lock: desk turn claim lock and lease fence left out");
      return {
        contents: source.replace(SKIP_LOCKED, ""),
        loader: "ts",
      };
    });
    build.onLoad({ filter: /\/src\/integrations\/desk-compiler\.ts$/ }, async ({ path }) => {
      const source = await Bun.file(path).text();
      const found = source.match(TURN_CLAIM_FENCE)?.length ?? 0;
      if (found !== 1)
        throw new Error(`drop-desk-turn-claim-lock: expected 1 turn claim fence, found ${found}`);
      return {
        contents: source.replace(TURN_CLAIM_FENCE, "false"),
        loader: "ts",
      };
    });
  },
});
