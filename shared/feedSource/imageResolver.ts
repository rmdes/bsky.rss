interface ImageCandidate {
  url?: string;
  type?: string;
  width?: number | string;
}

export interface ImageResolvableItem {
  enclosures?: ImageCandidate[];
  media?: {
    contents?: ImageCandidate[];
    groups?: Array<{contents?: ImageCandidate[]}>;
  };
}

// A feed's enclosure/media:content can carry non-image payloads (podcast
// <enclosure type="audio/mpeg">, <media:content type="video/mp4">). The pre-migration
// code only accepted a resolved URL when the field had no type or an image/* type;
// without this a podcast enclosure would be handed to the image downloader as a
// post image.
function isImage(candidate: ImageCandidate): boolean {
  return Boolean(candidate.url) && (!candidate.type || candidate.type.startsWith('image'));
}

// imageField is not a closed enum - some bots' feeds pass through FreshRSS's "User
// Query" folder-merge feature (which always emits media:content regardless of the
// original source), others point at a single source feed where the value was set by
// hand after inspecting that feed's own image convention. An unrecognized value falls
// back to undefined (caller falls back to Open Graph) rather than erroring, so a bot
// with a not-yet-mapped value degrades gracefully instead of breaking. Adding a new
// recognized value is a new `if` branch here, isolated from every other value.
//
// For media:content, the widest declared image wins: Guardian items list a 140-px media:content
// before a 460-px one, and the first one, stretched to a card, came out blurry. Images without a
// width rank after those with one; ties and the all-undefined case keep feed order.
export function resolveImage(
  item: ImageResolvableItem,
  imageField: string | undefined,
): {imageUrl: string | undefined; imageWidth?: number} {
  if (imageField === 'enclosure') return {imageUrl: item.enclosures?.find(isImage)?.url};
  if (imageField !== 'media:content') return {imageUrl: undefined};
  const top = item.media?.contents?.filter(isImage) ?? [];
  const candidates = top.length
    ? top
    : (item.media?.groups?.flatMap(group => group.contents ?? []).filter(isImage) ?? []);
  let best: {url?: string; width?: number} | undefined;
  for (const candidate of candidates) {
    const width = Number(candidate.width ?? NaN);
    const known = Number.isFinite(width) ? width : undefined;
    if (!best || (known !== undefined && (best.width === undefined || known > best.width))) {
      best = {url: candidate.url, width: known};
    }
  }
  if (!best) return {imageUrl: undefined};
  return best.width === undefined
    ? {imageUrl: best.url}
    : {imageUrl: best.url, imageWidth: best.width};
}

export function resolveImageUrl(
  item: ImageResolvableItem,
  imageField: string | undefined,
): string | undefined {
  return resolveImage(item, imageField).imageUrl;
}
