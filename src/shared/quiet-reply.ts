export const isQuietReply = (value: string) =>
  /^\s*`?NO_REPLY`?(?!@)(?:\b|$)/i.test(value) ||
  (value.trim().length <= 200 && /\bNO_REPLY\b(?!@)/i.test(value));

export const isNoReplyMarker = (value: string) =>
  /^[\s`*_"'“”‘’]*NO_REPLY[\s`*_"'“”‘’.]*$/i.test(value);
