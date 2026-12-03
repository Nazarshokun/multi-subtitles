Anthropic TypeScript SDK (@anthropic-ai/sdk 1.16.0), bundled with esbuild into one browser ES module:

  export { default as Anthropic } from "@anthropic-ai/sdk";
  export { jsonSchemaOutputFormat } from "@anthropic-ai/sdk/helpers/json-schema";

  npx esbuild entry.mjs --bundle --format=esm --platform=browser --minify --legal-comments=eof --outfile=anthropic-sdk.js

License: MIT, as published by Anthropic on npm (@anthropic-ai/sdk).
