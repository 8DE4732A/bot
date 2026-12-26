import { expect, test } from "bun:test";
import { DEFAULT_IMAGE_LIMITS as limits, type ImageProcessor } from "@earendil-works/pi-durable/tools";
import { createPiImages } from "@earendil-works/pi-durable/images/pi-images";
import { createProcessorLoader, getImageProcessor } from "../src/channels/runtime/image-processor.ts";
import { imagePixelSize } from "../src/channels/runtime/image-size.ts";
import { loadPiImagesWasm } from "../src/channels/runtime/pi-images-wasm.ts";

// 16×8 RGBA PNG，使用池化 Buffer 验证 Worker 传输不分离原图。
const png = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAABAAAAAICAYAAADwdn+XAAAAD0lEQVR4nGNgGAUMo4ABAAIIAAED2db7AAAAAElFTkSuQmCC",
  "base64",
);

test("pi-images 并发缩放：默认处理器与内嵌模块输出像素均符合限制", async () => {
  const original = Buffer.from(png);
  for (const processor of [await getImageProcessor(), createPiImages(await loadPiImagesWasm())]) {
    expect(processor).toBeDefined();
    const results = await Promise.all(Array.from({ length: 4 }, () =>
      processor!.prepare(png, "image/png", { ...limits, maxWidth: 8 })));
    for (const result of results) {
      expect(result).toBeDefined();
      expect(imagePixelSize(Buffer.from(result!.data, "base64"), result!.mimeType))
        .toEqual({ width: 8, height: 4 });
    }
    expect(png).toEqual(original);
  }
});

test("探测超时切换备用处理器，共享初始化，过大像素在解码前被拒绝", async () => {
  let calls = 0;
  const fallback: ImageProcessor = {
    async prepare() {
      calls++;
      return { data: png.toString("base64"), mimeType: "image/png" };
    },
  };
  const get = createProcessorLoader([() => new Promise(() => {}), async () => fallback], { probeTimeout: 10 });
  const [a, b] = await Promise.all([get(), get()]);
  expect(a).toBeDefined();
  expect(a).toBe(b);
  const huge = Buffer.from(png);
  huge.writeUInt32BE(10_000, 16);
  huge.writeUInt32BE(10_000, 20);
  expect(await a!.prepare(huge, "image/png", limits)).toBeUndefined();
  expect(calls).toBe(1);
});

test("失败后冷却重试，单图处理超时有界", async () => {
  let attempts = 0;
  const get = createProcessorLoader([async () => {
    if (++attempts === 1) throw new Error("load failed");
    let probe = true;
    return {
      async prepare() {
        if (!probe) return new Promise<never>(() => {});
        probe = false;
        return { data: png.toString("base64"), mimeType: "image/png" };
      },
    };
  }], { cooldown: 30, prepareTimeout: 10 });
  expect(await get()).toBeUndefined();
  expect(await get()).toBeUndefined();
  expect(attempts).toBe(1);
  await Bun.sleep(40);
  const recovered = await get();
  expect(recovered).toBeDefined();
  await expect(recovered!.prepare(png, "image/png", limits)).rejects.toThrow("timed out");
  expect(await get()).toBeUndefined();
  await Bun.sleep(40);
  const replacement = await get();
  expect(replacement).toBeDefined();
  expect(replacement).not.toBe(recovered);
});
