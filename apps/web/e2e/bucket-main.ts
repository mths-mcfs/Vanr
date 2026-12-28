type FakeS3 = { endpoint: string; bucket: string; stop(): void };
const source = new URL("../../server/test/fake-s3.ts", import.meta.url).pathname;
const { startFakeS3 } = (await import(source)) as { startFakeS3: (bucket: string) => FakeS3 };

const bucket = startFakeS3("journey-files");
console.log(JSON.stringify({ endpoint: bucket.endpoint, bucket: bucket.bucket }));
const leave = () => {
  bucket.stop();
  process.exit(0);
};
process.on("SIGTERM", leave);
process.stdin.on("end", leave);
process.stdin.on("close", leave);
process.stdin.resume();
