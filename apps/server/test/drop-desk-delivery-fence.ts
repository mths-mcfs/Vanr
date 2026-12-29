import { plugin } from "bun";

const CLAIM_FENCE = /eq\(msgs\.deliveryClaimToken, ownership\.claimToken\),/g;

plugin({
  name: "drop desk delivery claim token fence",
  setup(build) {
    build.onLoad({ filter: /\/src\/desk\/delivery\.ts$/ }, async ({ path }) => {
      const source = await Bun.file(path).text();
      const found = source.match(CLAIM_FENCE)?.length ?? 0;
      if (found !== 1)
        throw new Error(`drop-desk-delivery-fence: expected 1 claim token check helper, found ${found}`);
      console.error("drop-desk-delivery-fence: deliveryClaimToken checks left out");
      return {
        contents: source
          .replace(CLAIM_FENCE, "sql`true`,")
          .replace(/eq\(msgs\.deliveryAttempt, ownership\.attempt\),/g, "sql`true`,"),
        loader: "ts",
      };
    });
  },
});
