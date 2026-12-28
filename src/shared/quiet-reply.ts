export const isQuietReply = (value: string) =>
  /^\s*`?NO_REPLY`?(?!@)(?:\b|$)/i.test(value) ||
  (value.trim().length <= 200 && /\bNO_REPLY\b(?!@)/i.test(value));

export const isNoReplyMarker = (value: string) =>
  /^[\s`*_"'“”‘’]*NO_REPLY[\s`*_"'“”‘’.]*$/i.test(value);

export const endsWithNoReplyMarker = (value: string) =>
  isNoReplyMarker(value) ||
  (isQuietReply(value) && /[.!?:\n][\s`*_"'“”‘’]*NO_REPLY[\s`*_"'“”‘’.]*$/.test(value));
