import { readFile } from "node:fs/promises";
import wasmPath from "@earendil-works/pi-images/pi-images.wasm" with { type: "file" };

// Bun --compile 将资源放在虚拟文件系统中，不能依赖部署目录有 node_modules。
export async function loadPiImagesWasm(): Promise<WebAssembly.Module> {
  return WebAssembly.compile(new Uint8Array(await readFile(wasmPath)));
}
