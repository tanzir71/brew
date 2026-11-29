const exports = {
  articleRule: { src: '/figma/rules/771bd.svg', width: 14, height: 14 },
  phoneBrewSmall: { src: '/figma/phone/1f852.svg', width: 18, height: 18 },
  phoneChevron: { src: '/figma/phone/2ca4f.svg', width: 14, height: 14 },
  phoneHeaderSearch: { src: '/figma/phone/f7956.svg', width: 20, height: 20 },
  phoneMore: { src: '/figma/phone/bbf9f.svg', width: 20, height: 20 },
  phoneBrew: { src: '/figma/phone/e5300.svg', width: 20, height: 20 },
  phoneLetters: { src: '/figma/phone/21715.svg', width: 20, height: 20 },
  phoneToday: { src: '/figma/phone/a8369.svg', width: 20, height: 20 },
  phoneLibrary: { src: '/figma/phone/53b3f.svg', width: 20, height: 20 },
  phoneSearch: { src: '/figma/phone/649aa.svg', width: 20, height: 20 },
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
