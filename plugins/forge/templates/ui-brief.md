# UI brief

Every line is a default until the user changes it. One line per choice.

## Users and top tasks

| Role | Top task | Device |
|---|---|---|
| <role> | <task in the user's words> | <desktop, phone, tablet> |

## Devices and widths

- Widths: 320, 375, 768, 1280
- Phone use: <yes for <role> / no>

## Brand inputs

- Logo: <file or "placeholder">
- Colours: <values or "none given">
- Font: <name with licence file, or "system font">
- References: <URL or picture, or "none">

## Kit

- Carrier: own CSS with wrapper components (a later change of the carrier costs a new kit)
- Base kit: <seed / the kit of feature <name> / extracted from the product>

## Themes

- light, dark

## Languages

- Base language: <en-GB>
- Others: <none> (not reviewed by the user; checked by script only)

## Formats

See `formats.json`. Samples:

| Type | Input | Shown |
|---|---|---|
| date | 2026-03-04 | 04 Mar 2026 |
| time | 14:05 | 14:05 |
| money | 1234.5 | 1,234.50 € |
| number | 1234.567 | 1,234.57 |
| percent | 0.125 | 12.5% |
| negative | -42 | -42 |
| large money | 1234567.89 | 1,234,567.89 € |
| zero | 0 | 0.00 € |

## Accessibility

- WCAG 2.2 AA. Target size 24 px. Focus is visible on every control.

## Assets

- Icon set: seed icons of the kit
- Pictures and illustrations: none

## Print and PDF

- Engine: HTML to PDF

## Quality limits

- Spacing values off the token scale: 0
- Type steps in use: at most 6
- Radius values: at most 3
- Primary actions per view: 1
- Different left edges per view at 1280: at most 6

## Taste lessons in use

- <line from taste.md, or "none">

## Environment

- Locale: <en-GB>
- Time zone: <Europe/London>
- Currency: <EUR>
- Clock of the mock data: <2026-03-14T10:30:00Z>
