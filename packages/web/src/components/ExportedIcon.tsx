const exports = {
  briefSparkle: { src: '/figma/brief/5ea39.svg', width: 16, height: 16 },
  briefClose: { src: '/figma/brief/871a1.svg', width: 16, height: 16 },
  briefMail: { src: '/figma/brief/79e7a.svg', width: 14, height: 14 },
  folder: { src: '/figma/components/82232.svg', width: 14, height: 14 },
  search: { src: '/figma/components/872aa.svg', width: 16, height: 16 },
  lock: { src: '/figma/components/291ba.svg', width: 11, height: 11 },
  point: { src: '/figma/components/fb52b.svg', width: 5, height: 10 },
  unread: { src: '/figma/reader/unread.svg', width: 6, height: 6 },
} as const;

/** The original SVG alpha geometry at its exported size, painted by the theme. */
export function ExportedIcon({ name }: { name: keyof typeof exports }) {
  const asset = exports[name];
  return (
    <span
      className="brew-exported-icon"
      aria-hidden="true"
      data-figma-asset={asset.src}
      style={{ width: asset.width, height: asset.height, maskImage: `url("${asset.src}")` }}
    />
  );
}
