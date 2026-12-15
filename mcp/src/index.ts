#!/usr/bin/env node

// Each mode loads only its own transport, so an http-stack failure cannot break stdio.
if (process.argv.includes('--http')) {
  import('./http.js')
    .then(({ runHttp }) => runHttp())
    .catch((err) => {
      console.error('Fatal:', err instanceof Error ? err.message : String(err));
      process.exit(1);
    });
} else {
  const { runStdio } = await import('./stdio.js');
  runStdio();
}
