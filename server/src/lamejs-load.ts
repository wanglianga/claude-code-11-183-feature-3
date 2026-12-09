/**
 * @breezystack/lamejs 是纯 ESM 包；本服务编译为 CommonJS。
 * 通过运行时动态 import() 加载（new Function 包裹以避免 tsc 把 import() 降级为 require，
 * 否则会命中该包为 require 准备的 IIFE 产物而拿不到导出）。
 */

export interface Mp3EncoderInstance {
  encodeBuffer(samples: Int16Array): Uint8Array;
  flush(): Uint8Array;
}

export interface LamejsModule {
  Mp3Encoder: new (channels: number, sampleRate: number, kbps: number) => Mp3EncoderInstance;
}

let cached: Promise<LamejsModule> | null = null;

export function loadLamejs(): Promise<LamejsModule> {
  if (!cached) {
    const dynImport = new Function('specifier', 'return import(specifier)') as (
      specifier: string,
    ) => Promise<LamejsModule>;
    cached = dynImport('@breezystack/lamejs');
  }
  return cached;
}
