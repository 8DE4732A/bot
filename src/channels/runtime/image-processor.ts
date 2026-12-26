import {
  DEFAULT_IMAGE_LIMITS,
  type ImageProcessor,
} from "@earendil-works/pi-durable/tools";
import { logger } from "../../utils/logger.ts";
import { imagePixelSize, MAX_DECODE_PIXELS } from "./image-size.ts";
import { loadPiImagesWasm } from "./pi-images-wasm.ts";

const INLINE_IMAGE_TYPES = new Set(["image/jpeg", "image/png", "image/gif", "image/webp"]);

const PROBE_PNG = new Uint8Array(
  Buffer.from(
    "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==",
    "base64",
  ),
);

// 限制异步等待，无法抢占主线程上已经开始的同步 WASM 解码。
async function bounded<T>(work: Promise<T>, ms: number, onTimeout?: () => void): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      work,
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => {
          onTimeout?.();
          reject(new Error("Image preparation timed out"));
        }, ms);
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}

async function worker(): Promise<ImageProcessor> {
  const { createNodePiImages } = await import("@earendil-works/pi-durable/images/pi-images/node");
  return createNodePiImages();
}

async function embedded(): Promise<ImageProcessor> {
  const { createPiImages } = await import("@earendil-works/pi-durable/images/pi-images");
  return createPiImages(await loadPiImagesWasm());
}

// 各入口共享初始化和冷却状态。单张损坏图片不会使整个处理器失效。
export function createProcessorLoader(
  factories: Array<() => Promise<ImageProcessor>>,
  { cooldown = 30_000, probeTimeout = 5_000, prepareTimeout = 10_000 } = {},
) {
  let pending: Promise<ImageProcessor | undefined> | undefined;
  let retryAt = 0;

  async function load(): Promise<ImageProcessor | undefined> {
    for (const factory of factories) {
      try {
        const processor = await bounded(factory().then(async (candidate) => {
          const probe = await candidate.prepare(PROBE_PNG, "image/png", DEFAULT_IMAGE_LIMITS);
          if (!probe) throw new Error("Image probe failed");
          return candidate;
        }), probeTimeout);
        let expired = false;
        const guarded: ImageProcessor = {
          async prepare(bytes, mimeType, limits) {
            if (expired) return undefined;
            const size = imagePixelSize(bytes, mimeType);
            if (size && size.width * size.height > MAX_DECODE_PIXELS) return undefined;
            return bounded(processor.prepare(bytes, mimeType, limits), prepareTimeout, () => {
              // 同批旧请求可能更晚超时，不得清掉下一次初始化的处理器。
              if (expired) return;
              expired = true;
              pending = undefined;
              retryAt = Date.now() + cooldown;
            });
          },
        };
        return guarded;
      } catch (error) {
        logger.debug("VisionInput", `pi-images ${factory.name} unavailable: ${error}`);
      }
    }
    logger.warn("VisionInput", "pi-images unavailable, oversized images will be skipped");
    retryAt = Date.now() + cooldown;
    return undefined;
  }

  return function get(): Promise<ImageProcessor | undefined> {
    if (Date.now() < retryAt) return Promise.resolve(undefined);
    pending ??= load().then((result) => {
      if (!result) pending = undefined;
      return result;
    });
    return pending;
  };
}

export const getImageProcessor = createProcessorLoader(
  import.meta.url.startsWith("file:///$bunfs/") ? [embedded] : [worker, embedded],
);

export function createLazyImageProcessor(): ImageProcessor {
  return {
    async prepare(bytes, mimeType, limits) {
      const processor = await getImageProcessor();
      if (processor) return processor.prepare(bytes, mimeType, limits);
      const size = imagePixelSize(bytes, mimeType);
      if (size && size.width * size.height > MAX_DECODE_PIXELS) return undefined;
      if (INLINE_IMAGE_TYPES.has(mimeType) && Math.ceil(bytes.byteLength / 3) * 4 <= limits.maxBytes) {
        return { data: Buffer.from(bytes).toString("base64"), mimeType };
      }
      return undefined;
    },
  };
}
