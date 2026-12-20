import type { Pt } from "./rough"

/** Kresby 320 × 240. Tahy jdou v pořadí, v jakém by je kreslila ruka. */
export type Stroke = {
  p: Pt[]
  /** Oblouk body místo lomené čáry. */
  curve?: boolean
  closed?: boolean
  /** `fill` = žlutá plocha, `thin` = tenká čára jedním tahem, `acid` = žlutá fixa. */
  as?: "fill" | "thin" | "acid"
}
export type Drawing = { strokes: Stroke[]; text?: { at: Pt; rotate: number; size: number; value: string }[] }

const oval = (cx: number, cy: number, rx: number, ry = rx, from = 0, to = 360, n = 12): Pt[] =>
  Array.from({ length: n + (to - from < 360 ? 1 : 0) }, (_, i) => {
    const a = ((from + ((to - from) * i) / n) * Math.PI) / 180
    return [Math.round((cx + rx * Math.cos(a)) * 10) / 10, Math.round((cy + ry * Math.sin(a)) * 10) / 10] as const
  })
const line = (x0: number, y0: number, x1: number, y1: number, as?: Stroke["as"]): Stroke => ({ p: [[x0, y0], [x1, y1]], as })
const ring = (cx: number, cy: number, rx: number, ry = rx, as?: Stroke["as"]): Stroke => ({ p: oval(cx, cy, rx, ry), curve: true, closed: true, as })
const arc = (cx: number, cy: number, rx: number, ry: number, from: number, to: number, as?: Stroke["as"]): Stroke => ({
  p: oval(cx, cy, rx, ry, from, to, 8),
  curve: true,
  as,
})
/** Šrafovaný stín na zemi. */
const ground = (x0: number, x1: number, y: number): Stroke[] => [
  line(x0, y, x1, y, "thin"),
  ...Array.from({ length: Math.floor((x1 - x0) / 22) }, (_, i) => line(x0 + 14 + i * 22, y + 3, x0 + 4 + i * 22, y + 12, "thin")),
]

const cart: Drawing = {
  strokes: [
    { p: [[78, 76], [276, 88], [254, 160], [104, 160]], closed: true, as: "fill" },
    { p: [[22, 44], [52, 44], [64, 62], [94, 152], [84, 180], [250, 180]] },
    { p: [[68, 66], [272, 78], [248, 152], [94, 152]], closed: true },
    line(76, 94, 264, 103, "thin"),
    line(85, 123, 256, 128, "thin"),
    line(108, 69, 122, 151, "thin"),
    line(148, 71, 154, 151, "thin"),
    line(190, 74, 186, 151, "thin"),
    line(231, 76, 218, 151, "thin"),
    ring(108, 201, 14),
    ring(108, 201, 4, 4, "thin"),
    ring(228, 201, 14),
    ring(228, 201, 4, 4, "thin"),
    // pavučina v rohu — dlouho tu nic nebylo
    line(272, 78, 228, 112, "thin"),
    { p: [[244, 77], [249, 92], [265, 100]], curve: true, as: "thin" },
    { p: [[226, 76], [238, 100], [258, 119]], curve: true, as: "thin" },
    // cedulka na provázku
    { p: [[94, 152], [78, 140], [58, 132]], curve: true, as: "thin" },
    { p: [[20, 126], [58, 118], [64, 148], [26, 156]], closed: true },
    // moucha a její let
    { p: [[120, 44], [140, 22], [166, 30], [160, 50], [142, 44], [158, 18], [196, 22], [214, 40]], curve: true, as: "acid" },
    ring(222, 44, 5, 4),
    ring(219, 36, 5, 3, "thin"),
    ring(227, 37, 5, 3, "thin"),
    ...ground(70, 290, 218),
  ],
  text: [{ at: [28, 144], rotate: -11, size: 14, value: "0 ks" }],
}

const podpora: Drawing = {
  strokes: [
    { p: [[82, 60], [122, 34], [136, 76], [112, 94]], closed: true, as: "fill" },
    { p: [[206, 42], [244, 72], [212, 98], [188, 78]], closed: true, as: "fill" },
    { p: [[238, 166], [202, 196], [186, 156], [210, 140]], closed: true, as: "fill" },
    { p: [[116, 194], [78, 164], [110, 138], [134, 156]], closed: true, as: "fill" },
    ring(160, 116, 92, 90),
    ring(160, 116, 42, 41),
    line(78, 70, 120, 98),
    line(112, 38, 138, 80),
    line(206, 38, 182, 80),
    line(242, 72, 200, 98),
    line(242, 162, 200, 134),
    line(208, 194, 182, 152),
    line(112, 194, 138, 152),
    line(78, 162, 120, 134),
    { p: [[54, 78], [26, 100], [30, 136], [58, 152]], curve: true, as: "thin" },
    { p: [[266, 78], [294, 100], [290, 136], [262, 152]], curve: true, as: "thin" },
    { p: [[66, 216], [96, 208], [126, 218], [156, 209], [188, 219], [220, 209], [256, 217]], curve: true, as: "acid" },
    { p: [[100, 232], [130, 225], [160, 233], [192, 225], [222, 232]], curve: true, as: "thin" },
  ],
}

const podminky: Drawing = {
  strokes: [
    { p: [[84, 32], [206, 22], [226, 208], [100, 218]], closed: true, as: "fill" },
    { p: [[74, 24], [174, 16], [204, 42], [216, 200], [90, 210]], closed: true },
    { p: [[174, 16], [178, 46], [204, 42]] },
    line(94, 56, 150, 51, "thin"),
    line(96, 78, 186, 71, "thin"),
    line(98, 96, 188, 89, "thin"),
    line(100, 114, 172, 108, "thin"),
    line(101, 132, 192, 125, "thin"),
    line(102, 150, 150, 146, "thin"),
    // podpis
    { p: [[108, 186], [118, 168], [124, 186], [134, 172], [140, 184], [150, 172], [158, 183], [176, 178]], curve: true },
    line(104, 194, 190, 187, "thin"),
    // tužka
    { p: [[182, 176], [190, 152], [262, 72], [280, 88], [206, 168]], closed: true },
    line(190, 152, 206, 168),
    line(252, 83, 270, 99),
    line(198, 160, 264, 88, "thin"),
    // lupa nechce: žádné drobné písmo
    { p: [[236, 190], [248, 204], [276, 168]], as: "acid" },
  ],
}

const gdpr: Drawing = {
  strokes: [
    { p: [[84, 112], [214, 108], [220, 212], [92, 216]], closed: true, as: "fill" },
    { p: [[74, 104], [204, 100], [210, 204], [82, 208]], closed: true },
    { p: [[96, 103], [94, 62], [108, 34], [140, 24], [172, 34], [186, 62], [184, 100]], curve: true },
    { p: [[114, 102], [112, 66], [122, 50], [140, 44], [158, 50], [168, 66], [166, 101]], curve: true },
    ring(142, 144, 13),
    { p: [[136, 156], [130, 184], [156, 183], [149, 156]] },
    line(86, 118, 112, 117, "thin"),
    line(88, 194, 104, 193, "thin"),
    // klíč zůstává u tebe
    ring(258, 92, 20),
    ring(258, 92, 8, 8, "thin"),
    { p: [[256, 112], [252, 186]] },
    { p: [[254, 160], [272, 162], [271, 174], [253, 172]] },
    { p: [[252, 186], [266, 187]] },
    { p: [[230, 44], [236, 58]], as: "acid" },
    { p: [[258, 36], [258, 54]], as: "acid" },
    { p: [[288, 44], [280, 60]], as: "acid" },
  ],
}

const cookies: Drawing = {
  strokes: [
    { p: [[150, 40], [94, 56], [66, 110], [82, 170], [134, 204], [194, 196], [230, 156], [234, 120], [204, 112], [196, 82], [168, 76]], curve: true, closed: true, as: "fill" },
    // kolečko s kousancem
    {
      p: [[154, 28], [104, 34], [66, 68], [54, 116], [70, 166], [112, 198], [166, 200], [208, 174], [228, 132], [210, 126], [204, 106], [186, 100], [184, 78], [166, 70], [168, 46], [154, 28]],
      curve: true,
    },
    ring(108, 80, 11, 9),
    ring(96, 134, 10, 11),
    ring(146, 112, 11, 10),
    ring(138, 164, 12, 9),
    ring(184, 148, 10, 9),
    line(128, 52, 134, 56, "thin"),
    line(78, 104, 84, 106, "thin"),
    line(116, 182, 122, 180, "thin"),
    line(166, 178, 171, 174, "thin"),
    line(118, 108, 123, 111, "thin"),
    // drobky
    { p: [[206, 60], [218, 54], [222, 66], [211, 70]], closed: true },
    { p: [[240, 84], [250, 82], [249, 92], [241, 93]], closed: true },
    { p: [[232, 38], [238, 36], [239, 43], [232, 44]], closed: true, as: "thin" },
    { p: [[264, 112], [270, 111], [269, 118], [263, 118]], closed: true, as: "thin" },
    { p: [[268, 40], [254, 60]], as: "acid" },
    { p: [[290, 72], [270, 82]], as: "acid" },
    ...ground(88, 222, 216),
  ],
}

const reklamace: Drawing = {
  strokes: [
    { p: [[108, 50], [216, 48], [216, 212], [108, 214]], closed: true, as: "fill" },
    // tričko
    {
      p: [[122, 30], [98, 38], [42, 82], [66, 116], [98, 96], [98, 206], [208, 206], [208, 96], [240, 116], [264, 82], [208, 38], [184, 30]],
    },
    { p: [[122, 30], [134, 48], [153, 54], [172, 48], [184, 30]], curve: true },
    { p: [[122, 30], [153, 36], [184, 30]], curve: true, as: "thin" },
    line(50, 90, 73, 111, "thin"),
    line(256, 90, 233, 111, "thin"),
    // trhlina sešitá stehy
    { p: [[126, 94], [138, 106], [134, 118], [150, 128], [146, 142], [164, 154]] },
    line(124, 110, 142, 98, "thin"),
    line(130, 124, 150, 116, "thin"),
    line(140, 138, 160, 128, "thin"),
    line(148, 156, 168, 144, "thin"),
    // jehla a nit
    { p: [[164, 154], [190, 170], [230, 152], [254, 168], [246, 190]], curve: true, as: "acid" },
    line(232, 214, 262, 160),
    ring(259, 167, 3, 5, "thin"),
    line(108, 196, 198, 196, "thin"),
  ],
}

const doprava: Drawing = {
  strokes: [
    { p: [[112, 66], [226, 62], [230, 154], [118, 158]], closed: true, as: "fill" },
    // krabice na prkně
    { p: [[104, 58], [218, 54], [222, 148], [108, 152]], closed: true },
    { p: [[104, 58], [134, 32], [246, 30], [218, 54]] },
    { p: [[246, 30], [250, 120], [222, 148]] },
    { p: [[148, 56], [174, 31]], as: "thin" },
    { p: [[172, 55], [198, 31]], as: "thin" },
    { p: [[148, 56], [149, 84], [156, 78], [163, 85], [172, 79], [172, 55]], as: "thin" },
    line(122, 132, 150, 131, "thin"),
    line(122, 140, 142, 139, "thin"),
    { p: [[190, 134], [198, 122], [206, 133]], as: "thin" },
    line(198, 122, 198, 142, "thin"),
    { p: [[66, 152], [84, 164], [104, 168], [234, 164], [256, 158], [272, 144]], curve: true },
    { p: [[104, 176], [234, 172]], as: "thin" },
    ring(118, 189, 12),
    ring(118, 189, 3, 3, "thin"),
    ring(222, 186, 12),
    ring(222, 186, 3, 3, "thin"),
    line(26, 76, 84, 74, "acid"),
    line(44, 102, 88, 100, "acid"),
    line(18, 128, 78, 126, "acid"),
    ...ground(60, 290, 206),
  ],
}

const faq: Drawing = {
  strokes: [
    { p: [[46, 42], [184, 34], [190, 136], [52, 142]], closed: true, as: "fill" },
    {
      p: [[110, 20], [58, 26], [34, 54], [34, 98], [56, 126], [78, 130], [70, 162], [106, 132], [150, 128], [176, 102], [178, 54], [158, 26]],
      curve: true,
      closed: true,
    },
    { p: [[84, 62], [92, 46], [110, 42], [126, 52], [124, 70], [108, 82], [106, 96]], curve: true },
    ring(106, 110, 3, 3),
    {
      p: [[200, 94], [240, 94], [276, 108], [288, 138], [276, 168], [256, 178], [264, 206], [232, 184], [192, 182], [162, 164], [156, 146]],
      curve: true,
    },
    line(196, 122, 262, 120, "thin"),
    line(186, 140, 266, 138, "thin"),
    line(190, 158, 236, 156, "thin"),
    { p: [[208, 60], [220, 42]], as: "acid" },
    { p: [[224, 70], [244, 60]], as: "acid" },
    { p: [[198, 46], [200, 26]], as: "acid" },
  ],
}

export const DRAWINGS = {
  kosik: cart,
  podpora,
  "obchodni-podminky": podminky,
  gdpr,
  cookies,
  reklamace,
  doprava,
  faq,
} satisfies Record<string, Drawing>

export type SketchName = keyof typeof DRAWINGS
