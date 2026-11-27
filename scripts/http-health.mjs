try {
  const response = await fetch(
    'http://127.0.0.1:' + process.env.PORT + process.argv[2],
    { signal: AbortSignal.timeout(3000) },
  );
  if (response.status !== 200) process.exitCode = 1;
} catch {
  process.exitCode = 1;
}
