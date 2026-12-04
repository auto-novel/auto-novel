import { get } from 'lodash-es';

export const downloadFile = (filename: string, blob: Blob) => {
  const el = document.createElement('a');
  const url = URL.createObjectURL(blob);
  el.href = url;
  el.target = '_blank';
  el.download = filename;
  el.click();
  setTimeout(() => URL.revokeObjectURL(url), 60_000);
};

export const querySearch = <T>(
  data: T[],
  field: string,
  options: {
    query: string;
    enableRegexMode: boolean;
  },
): T[] => {
  const { query, enableRegexMode } = options;
  if (!query) {
    return data;
  }
  const buildSearchFilter = () => {
    const parts = query
      .trim()
      .split(' ')
      .filter((v) => v.length > 0);
    if (enableRegexMode) {
      const regs = parts.map((it) => new RegExp(it, 'i'));
      return (s: string) => !regs.some((r) => !r.test(s));
    } else {
      return (s: string) => !parts.some((r) => !s.includes(r));
    }
  };
  const filter = buildSearchFilter();
  return data.filter((it) => filter(get(it, field)));
};

export const safeJson = <T extends object>(text: string) => {
  try {
    return JSON.parse(text) as T;
  } catch {
    return undefined;
  }
};

export const delay = (ms: number, signal?: AbortSignal) =>
  new Promise<void>((resolve, reject) => {
    let timeout: number | null = null;
    const abortHandler = () => {
      clearTimeout(timeout!);
      reject(new DOMException('Aborted', 'AbortError'));
    };
    timeout = window.setTimeout(() => {
      resolve();
      signal?.removeEventListener('abort', abortHandler);
    }, ms);
    signal?.addEventListener('abort', abortHandler);
  });

export function checkIsMobile() {
  const a = navigator.userAgent || navigator.vendor || (window as any).opera;
  if (
    /(android|bb\d+|meego).+mobile|avantgo|bada\/|blackberry|blazer|compal|elaine|fennec|hiptop|iemobile|ip(hone|od)|iris|kindle|lge |maemo|midp|mmp|mobile.+firefox|netfront|opera m(ob|in)i|palm( os)?|phone|p(ixi|re)\/|plucker|pocket|psp|series(4|6)0|symbian|treo|up\.(browser|link)|vodafone|wap|windows ce|xda|xiino/i.test(
      a,
    ) ||
    /1207|6310|6590|3gso|4thp|50[1-6]i|770s|802s|a wa|abac|ac(er|oo|s-)|ai(ko|rn)|al(av|ca|co)|amoi|an(ex|ny|yw)|aptu|ar(ch|go)|as(te|us)|attw|au(di|-m|r |s )|avan|be(ck|ll|nq)|bi(lb|rd)|bl(ac|az)|br(e|v)w|bumb|bw-(n|u)|c55\/|capi|ccwa|cdm-|cell|chtm|cldc|cmd-|co(mp|nd)|craw|da(it|ll|ng)|dbte|dc-s|devi|dica|dmob|do(c|p)o|ds(12|-d)|el(49|ai)|em(l2|ul)|er(ic|k0)|esl8|ez([4-7]0|os|wa|ze)|fetc|fly(-|_)|g1 u|g560|gene|gf-5|g-mo|go(\.w|od)|gr(ad|un)|haie|hcit|hd-(m|p|t)|hei-|hi(pt|ta)|hp( i|ip)|hs-c|ht(c(-| |_|a|g|p|s|t)|tp)|hu(aw|tc)|i-(20|go|ma)|i230|iac( |-|\/)|ibro|idea|ig01|ikom|im1k|inno|ipaq|iris|ja(t|v)a|jbro|jemu|jigs|kddi|keji|kgt( |\/)|klon|kpt |kwc-|kyo(c|k)|le(no|xi)|lg( g|\/(k|l|u)|50|54|-[a-w])|libw|lynx|m1-w|m3ga|m50\/|ma(te|ui|xo)|mc(01|21|ca)|m-cr|me(rc|ri)|mi(o8|oa|ts)|mmef|mo(01|02|bi|de|do|t(-| |o|v)|zz)|mt(50|p1|v )|mwbp|mywa|n10[0-2]|n20[2-3]|n30(0|2)|n50(0|2|5)|n7(0(0|1)|10)|ne((c|m)-|on|tf|wf|wg|wt)|nok(6|i)|nzph|o2im|op(ti|wv)|oran|owg1|p800|pan(a|d|t)|pdxg|pg(13|-([1-8]|c))|phil|pire|pl(ay|uc)|pn-2|po(ck|rt|se)|prox|psio|pt-g|qa-a|qc(07|12|21|32|60|-[2-7]|i-)|qtek|r380|r600|raks|rim9|ro(ve|zo)|s55\/|sa(ge|ma|mm|ms|ny|va)|sc(01|h-|oo|p-)|sdk\/|se(c(-|0|1)|47|mc|nd|ri)|sgh-|shar|sie(-|m)|sk-0|sl(45|id)|sm(al|ar|b3|it|t5)|so(ft|ny)|sp(01|h-|v-|v )|sy(01|mb)|t2(18|50)|t6(00|10|18)|ta(gt|lk)|tcl-|tdg-|tel(i|m)|tim-|t-mo|to(pl|sh)|ts(70|m-|m3|m5)|tx-9|up(\.b|g1|si)|utst|v400|v750|veri|vi(rg|te)|vk(40|5[0-3]|-v)|vm40|voda|vulc|vx(52|53|60|61|70|80|81|83|85|98)|w3c(-| )|webc|whit|wi(g |nc|nw)|wmlb|wonu|x700|yas-|your|zeto|zte-/i.test(
      a.substr(0, 4),
    )
  ) {
    return true;
  }
  return false;
}

let audio: HTMLAudioElement | undefined;
let requestCount = 0;
export const requestKeepAlive = () => {
  if (!audio) {
    audio = new Audio(
      'data:audio/mp3;base64,SUQzBAAAAAAAI1RTU0UAAAAPAAADTGF2ZjU3LjcxLjEwMAAAAAAAAAAAAAAA/+M4wAAAAAAAAAAAAEluZm8AAAAPAAAAEAAABVgANTU1NTU1Q0NDQ0NDUFBQUFBQXl5eXl5ea2tra2tra3l5eXl5eYaGhoaGhpSUlJSUlKGhoaGhoaGvr6+vr6+8vLy8vLzKysrKysrX19fX19fX5eXl5eXl8vLy8vLy////////AAAAAExhdmM1Ny44OQAAAAAAAAAAAAAAACQCgAAAAAAAAAVY82AhbwAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA/+MYxAALACwAAP/AADwQKVE9YWDGPkQWpT66yk4+zIiYPoTUaT3tnU487uNhOvEmQDaCm1Yz1c6DPjbs6zdZVBk0pdGpMzxF/+MYxA8L0DU0AP+0ANkwmYaAMkOKDDjmYoMtwNMyDxMzDHE/MEsLow9AtDnBlQgDhTx+Eye0GgMHoCyDC8gUswJcMVMABBGj/+MYxBoK4DVpQP8iAtVmDk7LPgi8wvDzI4/MWAwK1T7rxOQwtsItMMQBazAowc4wZMC5MF4AeQAGDpruNuMEzyfjLBJhACU+/+MYxCkJ4DVcAP8MAO9J9THVg6oxRMGNMIqCCTAEwzwwBkINOPAs/iwjgBnMepYyId0PhWo+80PXMVsBFzD/AiwwfcKGMEJB/+MYxDwKKDVkAP8eAF8wMwIxMlpU/OaDPLpNKkEw4dRoBh6qP2FC8jCJQFcweQIPMHOBtTBoAVcwOoCNMYDI0u0Dd8ANTIsy/+MYxE4KUDVsAP8eAFBVpgVVPjdGeTEWQr0wdcDtMCeBgDBkgRgwFYB7Pv/zqx0yQQMCCgKNgonHKj6RRVkxM0GwML0AhDAN/+MYxF8KCDVwAP8MAIHZMDDA3DArAQo3K+TF5WOBDQw0lgcKQUJxhT5sxRcwQQI+EIPWMA7AVBoTABgTgzfBN+ajn3c0lZMe/+MYxHEJyDV0AP7MAA4eEwsqP/PDmzC/gNcwXUGaMBVBIwMEsmB6gaxhVuGkpoqMZMQjooTBwM0+S8FTMC0BcjBTgPwwOQDm/+MYxIQKKDV4AP8WADAzAKQwI4CGPhWOEwCFAiBAYQnQMT+uwXUeGzjBWQVkwTcENMBzA2zAGgFEJfSPkPSZzPXgqFy2h0xB/+MYxJYJCDV8AP7WAE0+7kK7MQrATDAvQRIwOADKMBuA9TAYQNM3AiOSPjGxowgHMKFGcBNMQU1FMy45OS41VVU/31eYM4sK/+MYxKwJaDV8AP7SAI4y1Yq0MmOIADGwBZwwlgIJMztCM0qU5TQPG/MSkn8yEROzCdAxECVMQU1FMy45OS41VTe7Ohk+Pqcx/+MYxMEJMDWAAP6MADVLDFUx+4J6Mq7NsjN2zXo8V5fjVJCXNOhwM0vTCDAxFpMYYQU+RlVMQU1FMy45OS41VVVVVVVVVVVV/+MYxNcJADWAAP7EAFVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVV/+MYxOsJwDWEAP7SAFVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVV/+MYxPMLoDV8AP+eAFVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVV/+MYxPQL0DVcAP+0AFVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVV',
    );
    audio.loop = true;
  }
  requestCount += 1;
  audio.play().catch(() => {});
};

export const releaseKeepAlive = () => {
  if (requestCount === 0) return;
  requestCount -= 1;
  if (requestCount === 0) {
    audio?.pause();
  }
};

type Context<T> = {
  finished: number;
  promises: Promise<T>[];
};

export const parallelExec = async <T>(
  fns: (() => Promise<T>)[],
  concurrent: number,
  beforeExec: (context: Context<T>) => void,
) => {
  const context: Context<T> = {
    finished: 0,
    promises: [],
  };
  for (const fn of fns) {
    const p = fn().finally(() => {
      context.promises.splice(context.promises.indexOf(p), 1);
      context.finished += 1;
    });
    context.promises.push(p);
    if (context.promises.length === concurrent) {
      beforeExec(context);
      await Promise.race(context.promises.values());
    }
  }
  while (context.promises.length > 0) {
    beforeExec(context);
    await Promise.race(context.promises.values());
  }
};

export namespace RegexUtil {
  const englishChars = /[a-z]|[A-Z]/;
  export const hasEnglishChars = (str: string) => englishChars.test(str);

  const hanzi = /[\u4E00-\u9FAF]/;
  export const hasHanzi = (str: string) => hanzi.test(str);

  const kanaChars = /[\u3041-\u3096]|[\u30A1-\u30FA]/;
  export const hasKanaChars = (str: string) => kanaChars.test(str);

  // U+1100–U+11FF: Hangul Jamo
  // U+3130–U+318F: Hangul Compatibility Jamo
  // U+A960–U+A97F: Hangul Jamo Extended-A
  // U+D7B0–U+D7FF: Hangul Jamo Extended-B
  const hangulJamo =
    /[\u1100-\u11FF]|[\u3130-\u318F]|[\uA960-\uA97F]|[\uD7B0-\uD7FF]/;

  // U+3200–U+321E: Parenthesised Hangul
  // U+3260–U+327E: Circled Hangul
  const hangulEnclosed = /[\u3200-\u321E]|[\u3260-\u327E]/;

  // U+FFA0–U+FFDC: Half-width Hangul
  const hangulHalfWidth = /[\uFFA0-\uFFDC]/;

  // U+AC00–U+D7A3: Hangul Syllables
  const hangulSyllables = /[\uAC00-\uD7AF]/;

  // https://en.wikipedia.org/wiki/Hangul#Unicode
  export const hasHangulChars = (str: string) =>
    hangulSyllables.test(str) ||
    hangulJamo.test(str) ||
    hangulEnclosed.test(str) ||
    hangulHalfWidth.test(str);

  export const countLanguageCharacters = (str: string) => {
    const countResult = { en: 0, ko: 0, jp: 0, zh: 0, total: str.length };
    for (const c of str) {
      if (hasKanaChars(c)) {
        countResult.jp += 1;
      } else if (hasHangulChars(c)) {
        countResult.ko += 1;
      } else if (hasHanzi(c)) {
        countResult.zh += 1;
      } else if (hasEnglishChars(c)) {
        countResult.en += 1;
      }
    }
    return countResult;
  };

  export function isUrl(str: string) {
    try {
      new URL(str);
      return true;
    } catch {
      return false;
    }
  }

  const imageExtensions = /\.(jpe?g|png|webp|gif|avif)$/i;
  export function isImageUrl(str: string) {
    try {
      return imageExtensions.test(new URL(str).pathname);
    } catch {
      return false;
    }
  }

  export const isSafari = (agent: string) =>
    /^((?!chrome|android).)*safari/i.test(agent);
}

export namespace Humanize {
  const unit = (rawNum: number, units: string[], times: number) => {
    const i = Math.floor(Math.log(rawNum) / Math.log(times));
    const j = Math.max(Math.min(i, units.length), 0);
    const fmtNum = (rawNum / Math.pow(times, j)).toFixed(2);
    return `${fmtNum}${units[j]}`;
  };

  export const bytes = (rawNum: number) =>
    unit(rawNum, ['B', 'KB', 'MB', 'GB', 'TB', 'PB'], 1024);
}

export const lazy = <T>(factory: () => T) => {
  let initialized = false;
  let value: T;

  return () => {
    if (!initialized) {
      initialized = true;
      try {
        value = factory();
      } catch (error) {
        initialized = false;
        throw error;
      }

      if (value instanceof Promise) {
        value.catch(() => {
          initialized = false;
        });
      }
    }
    return value;
  };
};

type BlockOnceState = {
  original: (...args: any[]) => any;
  blocked: (...args: any[]) => undefined;
  timer: ReturnType<typeof setTimeout>;
};

const blockOnceStates = new WeakMap<object, Map<string, BlockOnceState>>();

export function blockOnce<T extends (...args: any[]) => any>(
  target: Record<string, any>,
  key: string,
  timeout: number,
) {
  let states = blockOnceStates.get(target);
  const current = states?.get(key);

  if (current && target[key] === current.blocked) {
    clearTimeout(current.timer);
    current.timer = setTimeout(
      () => restoreBlockOnce(target, key, current),
      timeout,
    );
    return;
  }

  if (current) {
    clearTimeout(current.timer);
    states?.delete(key);
    if (states?.size === 0) {
      blockOnceStates.delete(target);
      states = undefined;
    }
  }

  const original = target[key] as T;
  const state: BlockOnceState = {
    original,
    blocked: (..._args: Parameters<T>): undefined => {
      restoreBlockOnce(target, key, state);
      return undefined;
    },
    timer: setTimeout(() => restoreBlockOnce(target, key, state), timeout),
  };

  states ??= new Map();
  states.set(key, state);
  blockOnceStates.set(target, states);
  target[key] = state.blocked;
}

function restoreBlockOnce(
  target: Record<string, any>,
  key: string,
  state: BlockOnceState,
) {
  clearTimeout(state.timer);

  const states = blockOnceStates.get(target);
  if (states?.get(key) !== state) return;

  states.delete(key);
  if (states.size === 0) blockOnceStates.delete(target);

  if (target[key] !== state.blocked) return;
  target[key] = state.original;
}

export * from './useHorizontalSwipe';
export * from './useOpenCC';
export * from './useShouldTopJob';
export * from './useStorage';
