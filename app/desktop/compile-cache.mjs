import * as nodeModule from 'node:module'

// Enable Node's built-in compile cache before entry imports without altering process.env.
try {
  if (typeof nodeModule.enableCompileCache === 'function') nodeModule.enableCompileCache()
} catch {
  // Compile cache is an optimization; never block host startup or write to the stdio pipe.
}
