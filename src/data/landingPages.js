/**
 * Search landing pages — real, working tool pages for specific jobs people
 * search for ("compress image to 50kb", "ssc photo resizer", "compress pdf to
 * 100kb"). Each one is an EXISTING tool with a preset applied (`toolId` +
 * `toolProps`) plus content written for that job — never a copy of another
 * page with the keyword swapped.
 *
 * Consolidation rules (see docs/SEO-STRATEGY.md):
 *  - "compress / resize / reduce image to N kb", "image compressor to N kb",
 *    "photo resize to N kb", "compress jpg to N kb" are one intent → one page
 *    per size: /compress-image-to-Nkb. Old /jpg-to-Nkb URLs redirect there.
 *  - SSC photo + SSC signature share one exam spec → one exam page, plus a
 *    signature-only page because the Signature Resizer is a different tool.
 *  - Sizes not listed here still work by URL (any size) but are noindex.
 *
 * Read by: src/routes.jsx (rendering), scripts/prerender.mjs (static HTML,
 * sitemap) and src/components/tool/LandingLinks.jsx (internal links).
 */
import { getFormSpec, specLine } from './formSpecs';

const kbText = (kb) => (kb >= 1024 && kb % 1024 === 0 ? `${kb / 1024} MB` : `${kb} KB`);
const kbSlug = (kb) => (kb >= 1024 && kb % 1024 === 0 ? `${kb / 1024}mb` : `${kb}kb`);

/* ================================================================ images */

// What each size is typically for, and roughly what fits at good quality
// (a photo encodes at ~1 bit per pixel as a good-quality JPEG). Every size
// has its OWN explanation, situations, tip and questions — the size pages
// must not be one page with the number swapped.
const IMAGE_SIZES = {
  10: {
    use: 'signatures, thumb impressions and tiny thumbnails',
    intro: `10 KB is the smallest limit you will meet on Indian application forms, and it is almost always meant for a signature, a thumb impression or a tiny ID thumbnail — not for a full photo.`,
    body: [
      `A signature is dark ink on white paper, which is why it fits in 10 KB at full clarity: big areas of plain white cost almost nothing in a JPEG. A typical 300 × 100 px signature comes out around 6–9 KB at good quality. A face photo is the opposite — skin, hair and background detail all need bytes — so a photo squeezed into 10 KB ends up about 250 × 320 px or visibly blocky.`,
      `Where you meet it: signature uploads (NEET and JEE accept signatures from 4 KB, SSC and IBPS from 10 KB), left-thumb impressions on some recruitment forms, and small profile thumbnails on government portals. When a form says "10–20 KB", 10 KB is the minimum, not the goal — aim for about 15 KB and you pass both checks.`,
      `Before compressing a signature, crop tightly around the ink and make the paper pure white. Grey shadows from a phone photo can double the file size and make the signature harder to read; the Signature Resizer cleans that up automatically.`,
    ],
    faqs: [
      { q: 'Why does my photo look bad at 10 KB?', a: 'There are too few bytes for the detail in a face. 10 KB is meant for signatures; if the form wants a photo, check its limit again — exam photos are usually allowed 20–50 KB.' },
      { q: 'The form says "minimum 10 KB" but my signature is only 6 KB. What now?', a: 'Use Increase Image Size: it raises the quality and, if needed, the dimensions until the file reaches the minimum, without changing how the signature looks.' },
      { q: 'Should a 10 KB signature be JPG or PNG?', a: 'JPG. Forms almost always ask for JPG, and a photographed signature saved as PNG is often bigger, not smaller.' },
    ],
  },
  20: {
    use: 'exam signatures and small passport-style photos',
    intro: `20 KB is the upper limit for exam signatures on SSC and IBPS forms, and a tight but workable size for a small passport-style photo.`,
    body: [
      `At 20 KB a standard 3.5 × 4.5 cm exam photo (about 350 × 450 px) still looks clean, as long as the background is plain. A signature has room to spare at 20 KB — it can be large and perfectly crisp.`,
      `Where you meet it: SSC and IBPS signatures (10–20 KB), the lower end of exam photo ranges (many forms say 20–50 KB, where 20 KB is the minimum), ID-card thumbnails, and school or coaching-centre admission forms.`,
      `Watch both ends of a range. If a portal says 20–50 KB, a 19 KB photo is rejected just like a 60 KB one, and portals count a kilobyte slightly differently. For a photo in a 20–50 KB range, a target of about 30 KB is the safest choice; use exactly 20 KB only when 20 KB is the maximum, as it is for signatures.`,
    ],
    faqs: [
      { q: 'Is 20 KB enough for a passport-size photo?', a: 'Yes for an online form: about 350 × 450 px fits at good quality. For printing, use the Passport Photo Maker instead — prints need more pixels than a 20 KB file holds.' },
      { q: 'My signature is 25 KB. How do I get it under 20 KB without losing clarity?', a: 'Drop it here with the 20 KB target. A signature reaches 20 KB just by lowering the JPEG quality a little; the ink stays sharp because white paper costs almost nothing.' },
      { q: 'The portal rejected my 20 KB photo as "too small". Why?', a: 'The form most likely says 20–50 KB, and the file landed just under its minimum. Set the target to 30 KB and upload again.' },
    ],
  },
  50: {
    use: 'exam and job-application photos',
    intro: `50 KB is the most common photo limit on Indian recruitment forms — SSC, IBPS, SBI and RRB all accept exam photos up to 50 KB.`,
    body: [
      `50 KB is comfortably enough for an exam photo: about 550 × 700 px at good quality, more than any exam portal displays. So the compressor usually only lowers the JPEG quality and does not need to shrink the photo at all.`,
      `Where you meet it: exam and job-application photos, thumb impressions (IBPS accepts 20–50 KB), small cropped ID-card images, and photo uploads on state recruitment and university portals.`,
      `Most rejections at 50 KB are not about the file size but the photo itself: a busy background, too much space above the head, or a dark indoor selfie. A plain, light background also compresses far better. If the form fixes the pixels too (for example 200 × 230), use the Exam Photo Resizer, which sets the pixels, background and KB together.`,
    ],
    faqs: [
      { q: 'My phone photo is 3 MB. Can it really go down to 50 KB?', a: 'Yes. A phone photo has around 12 megapixels — far more than a form needs. It is scaled to a sensible size and compressed, and still looks sharp at the size the portal shows it.' },
      { q: 'What resolution should a 50 KB exam photo be?', a: 'Whatever the form says in pixels; if it only gives a KB limit, around 400 × 500 px is plenty and leaves the file well inside 50 KB at high quality.' },
      { q: 'Does 50 KB work for a thumb impression?', a: 'Yes. Photograph the thumb impression on white paper in good light, crop it tightly, and it will fit 50 KB easily.' },
    ],
  },
  100: {
    use: 'university, scholarship and job-portal uploads and handwritten declarations',
    intro: `100 KB leaves room for a clear photo with fine detail. It is a common cap on university, scholarship and job-portal uploads, and for handwritten declarations on bank exam forms.`,
    body: [
      `At 100 KB a photo can be about 800 × 1000 px — sharp on screen and fine for most printed forms — and a photographed half-page of handwriting stays easy to read.`,
      `Where you meet it: the IBPS handwritten declaration (50–100 KB), university and college admission photos, scholarship portals, photos attached to visa or passport applications, and the photo on an online resume.`,
      `For a handwritten declaration or any photographed text, readability matters more than colour. Shoot in daylight with the page flat and filling the frame. Turning the page into clean black-on-white with the Document Scanner first lets it fit 100 KB at a much higher resolution than a raw photo.`,
    ],
    faqs: [
      { q: 'How do I bring a handwritten declaration under 100 KB?', a: 'Photograph it flat in good light, crop to the text, then compress it here with the 100 KB target. If it still looks grey or uneven, run it through the Document Scanner first.' },
      { q: 'The form says "less than 100 KB". Will the result pass?', a: 'Almost always. The file stays just under 100 KB, counting 1 KB as 1024 bytes. A few portals count 1 KB as 1000 bytes — if yours still says the file is too big, set the target to 95 KB.' },
      { q: 'Can I compress a screenshot to 100 KB?', a: 'Yes. Screenshots are usually PNG files and shrink a lot as JPG. Very small text in a screenshot can soften slightly, so keep the target as high as the form allows.' },
    ],
  },
  200: {
    use: 'NTA exam photos, email attachments and website images',
    intro: `200 KB is a generous limit. NTA exams — NEET, JEE Main and CUET — accept photos up to 200 KB, and it is a good size for email attachments and website images.`,
    body: [
      `At 200 KB a photo can be about 1100 × 1450 px, close to full HD. Most phone photos get under 200 KB without being resized at all — only the JPEG quality is lowered a little, which you will not notice.`,
      `Where you meet it: NTA exam photos (10–200 KB), online forms that accept larger photos, product and listing photos, and images for websites and blogs, where 100–200 KB keeps a large picture sharp without slowing the page down.`,
      `Because 200 KB is roomy, the size is rarely the problem — the photo rules are. Exam photos must show the face clearly, against a light plain background, recently taken. Fix those first, then compress.`,
    ],
    faqs: [
      { q: 'Is 200 KB the same as 0.2 MB?', a: 'Nearly — but portals count megabytes differently, so 0.2 MB can mean anything from 195 to 205 KB. If a "0.2 MB" limit rejects your file, set the target to 190 KB and it passes everywhere.' },
      { q: 'What size should website images be?', a: 'Large banner images work well at 100–200 KB; small thumbnails should be 20–50 KB. Smaller images make pages load faster, which also helps search ranking.' },
      { q: 'Will a 200 KB photo be good enough to print?', a: 'For a small print such as a passport photo or 4 × 6 inch photo, yes. For an A4 print, use a bigger file — the 500 KB size or the original.' },
    ],
  },
  500: {
    use: 'documents photographed on a phone, ID card scans and detailed images',
    intro: `500 KB is meant for documents and detailed images rather than portraits: pages photographed on a phone, ID card scans, product photos and portfolio uploads.`,
    body: [
      `At 500 KB an image can be about 1700 × 2300 px — enough to read small print on a photographed document, and enough for a sharp A4 print at normal viewing distance.`,
      `Where you meet it: certificate and ID uploads on government portals that accept images, insurance-claim and rental photos, e-commerce and property listing photos, and portfolio or design uploads.`,
      `For a photographed page, the Document Scanner gives a cleaner and smaller result than compressing the raw photo: it flattens the page, whitens the paper and sharpens the text. For several pages, turn them into one PDF with Image to PDF and use Compress PDF instead.`,
    ],
    faqs: [
      { q: 'How do I make a 5 MB phone photo 500 KB?', a: 'Drop it here with the 500 KB target. The tool lowers the quality and, if needed, the size until it fits — usually without any visible change.' },
      { q: 'Is a 500 KB image good enough to print?', a: 'For an A4 page at normal quality, yes: about 1700 × 2300 px prints at roughly 200 DPI.' },
      { q: 'Should I upload my document as an image or a PDF?', a: 'Whatever the form asks for. If it accepts both and you have several pages, a PDF keeps them together in one file.' },
    ],
  },
};
export const IMAGE_SIZE_PRESETS = Object.keys(IMAGE_SIZES).map(Number);

function imageSizePage(kb, indexed) {
  const size = kbText(kb);
  const info = IMAGE_SIZES[kb];
  const others = IMAGE_SIZE_PRESETS.filter((k) => k !== kb).slice(0, 4);
  const how = `Drop a JPG, PNG or WebP above — the target is already ${size}. It lowers the JPEG quality step by step until the file is just under ${size}, and only scales the picture down if quality alone can't get there. It runs in your browser, so the photo never leaves your device.`;
  return {
    slug: `compress-image-to-${kbSlug(kb)}`,
    toolId: 'compress-image',
    toolProps: { presetKB: kb, presetFormat: 'jpeg' },
    group: 'image-size',
    label: `Image to ${size}`,
    indexed,
    title: `Compress Image to ${size.replace(' ', '')} – Image Resizer ${size} Online Free`,
    h1: `Compress Image to ${size}`,
    description: info
      ? `Reduce a photo to under ${size} for ${info.use}. The target is already set to ${size}; it keeps the best quality that fits. JPG output, free, nothing uploaded.`
      : `Reduce a photo to under ${size} in seconds — the target is already set to ${size}, it keeps the best quality that fits and resizes only if it must. JPG output for forms. Free, nothing uploaded.`,
    seo: {
      breadcrumb: `Compress Image to ${size}`,
      h1: `How to reduce an image to ${size}`,
      intro: info ? `${info.intro} ${how}` : how,
      body: [
        ...(info ? info.body : [`Set any size you need — the tool searches for the highest JPEG quality that fits under ${size}.`]),
        `The result is a JPG, the format online forms accept and the one that gets smallest; a PNG or WebP is converted automatically (transparency becomes white). Need exact pixels as well as KB? The Exam Photo Resizer does both.`,
      ],
      steps: [
        'Drop your image (or several) onto the box above.',
        `The target is already ${size} — change it if your form says something else.`,
        'Click Compress. Each image is brought just under the target, and resized only if needed.',
        'Check the preview and file size, then download the JPG (or all of them as a ZIP).',
      ],
      faqs: [
        { q: `How do I reduce my photo size to ${size}?`, a: `Upload it here — the target is set to ${size}. The tool lowers quality until the file is just under ${size}; a very small target on a large photo also reduces the pixel size, because quality alone can't reach it.` },
        ...(info ? info.faqs : []),
        { q: 'Is my photo uploaded anywhere?', a: `No. Compression runs in your browser — the image never leaves your device, and you can do several at once and download them as a ZIP.` },
      ],
      related: [
        { id: 'exam-photo-resizer', text: 'exact pixels and KB for exam forms in one go' },
        { id: 'signature-resizer', text: 'signatures cleaned up and sized for forms' },
        ...(kb <= 20 ? [{ id: 'increase-image-size', text: 'when a file is below the minimum size' }] : []),
        ...(kb >= 100 ? [{ id: 'document-scanner', text: 'clean scans of photographed pages' }] : []),
        ...others.map((k) => ({ id: `compress-image-to-${kbSlug(k)}`, text: `when the limit is ${kbText(k)}` })),
        { id: 'resize-image', text: 'change the width and height in pixels' },
        { id: 'passport-photo', text: 'passport and visa photos with the right background' },
      ],
    },
  };
}

/* ============================================================ exam pages */

const EXAMS = {
  ssc: {
    slug: 'ssc-photo-resizer',
    name: 'SSC',
    exams: 'SSC CGL, CHSL, MTS, GD, CPO and Stenographer',
    title: 'SSC Photo Resizer – Photo 20–50 KB & Signature 10–20 KB (CGL, CHSL, MTS)',
    h1: 'SSC Photo & Signature Resizer',
    intro: 'Resize your photo and signature for the SSC application form — photo 20–50 KB, signature 10–20 KB, JPG. The SSC preset is already selected; nothing is uploaded.',
    rejections: [
      'Signature above 20 KB or below 10 KB — the most common SSC upload error. The tool lands it inside the window, topping up tiny files.',
      'Signature in capital letters — SSC rejects it. Sign in running hand.',
      'Photo with a cap, dark glasses or a busy background.',
    ],
  },
  upsc: {
    slug: 'upsc-photo-resizer',
    name: 'UPSC',
    exams: 'UPSC Civil Services (IAS), NDA, CDS, CAPF, ESE and other UPSC exams',
    title: 'UPSC Photo Resizer – Photo & Signature 20–300 KB, 350–1000 px (OTR)',
    h1: 'UPSC Photo & Signature Resizer',
    intro: 'Resize your photo and signature for UPSC One Time Registration and exam forms — 20–300 KB JPG, between 350 and 1000 px on each side. Nothing is uploaded.',
    rejections: [
      'Image smaller than 350 px on any side — UPSC rejects it even if the KB size is fine.',
      'File under 20 KB — very plain signatures can come out this small; the tool tops them up automatically.',
      'Photo without your name and the date it was taken printed on it — the UPSC preset adds them in a white strip under the photo.',
      'Photo older than the limit in the notice, or with the face too small in the frame.',
    ],
  },
  ibps: {
    slug: 'ibps-photo-resizer',
    name: 'IBPS & SBI',
    exams: 'IBPS PO, Clerk, SO and RRB, SBI PO and Clerk, RBI and other bank exams',
    title: 'IBPS & SBI Photo Resizer – 200×230 px Photo, 140×60 px Signature',
    h1: 'IBPS & SBI Photo & Signature Resizer',
    intro: 'Make the photo (200 × 230 px, 20–50 KB) and signature (140 × 60 px, 10–20 KB) that IBPS and SBI forms ask for. Thumb impression? Use the Signature Resizer\'s thumb preset.',
    rejections: [
      'A signature photographed with lots of empty paper around it looks tiny at 140 × 60 — the auto-clean trims the paper so the ink fills the box.',
      'Left thumb impression smudged or too faint — press firmly on a fresh ink pad.',
      'Handwritten declaration not in your own handwriting or not in English.',
    ],
  },
  rrb: {
    slug: 'rrb-photo-resizer',
    name: 'RRB (Railway)',
    exams: 'RRB NTPC, Group D, ALP, JE and other Railway Recruitment Board exams',
    title: 'RRB Photo Resizer – Railway Photo 20–50 KB & Signature Resize (NTPC, Group D)',
    h1: 'RRB Railway Photo & Signature Resizer',
    intro: 'Resize your photo (20–50 KB) and signature for Railway (RRB) applications — NTPC, Group D, ALP. Check your CEN notification for the exact numbers; adjust them with Custom size.',
    rejections: [
      'Photo not recent or face not clearly visible — RRB also matches it at the exam centre.',
      'Signature in capital letters or in pencil.',
      'Wrong format — upload JPG, not PNG or PDF.',
    ],
  },
  nta: {
    slug: 'neet-photo-resizer',
    name: 'NEET',
    exams: 'NEET UG, JEE Main, CUET and other NTA exams',
    title: 'NEET Photo Resizer – Photo 10–200 KB & Signature 4–30 KB (NTA, JEE, CUET)',
    h1: 'NEET Photo & Signature Resizer',
    intro: 'Resize your passport-size photo (10–200 KB) and signature (4–30 KB) for NEET, JEE Main and CUET forms. The NTA preset is already selected; nothing is uploaded.',
    rejections: [
      'Photo with less than about 80 % of the frame showing your face, or not on a white background.',
      'Signature in capital letters — NTA asks for running hand in black ink.',
      'Using an old photo — NTA asks for a recent one taken in the exam year.',
    ],
  },
};

function examPage(key) {
  const e = EXAMS[key];
  const s = getFormSpec(key);
  return {
    slug: e.slug,
    toolId: 'exam-photo-resizer',
    toolProps: { presetKey: key, heading: e.h1, intro: e.intro },
    group: 'exam',
    label: `${e.name} photo`,
    indexed: true,
    title: e.title,
    h1: e.h1,
    description: `${e.intro.split('.')[0]}. Crops, sets a white background and hits the KB limit automatically. Free, works on your phone.`,
    seo: {
      breadcrumb: e.h1,
      h1: `How to resize your photo and signature for ${e.name}`,
      intro: `This page opens the Exam Photo & Signature Resizer with the ${e.name} sizes already chosen. It centre-crops your photo to the right shape, can replace the background with white or light blue, trims and whitens your signature, and brings each file inside the KB range — all in your browser.`,
      body: [
        `Used for: ${e.exams}.`,
        `Sizes used here — photo: ${specLine(s.photo)}; signature: ${specLine(s.sign)}.${s.thumb ? ` Thumb impression: ${specLine(s.thumb)}.` : ''}`,
        s.note,
        `Common reasons ${e.name} uploads get rejected: ${e.rejections.join(' ')}`,
        'Portals change the numbers between recruitment cycles. If your notification says something different, pick "Custom size" and type its numbers in — everything else works the same.',
      ],
      steps: [
        `The ${e.name} preset is already selected above.`,
        'Add your photo — a clear, front-facing picture. Use Crop if you need to frame it, and tick "Remove & replace the background" for a plain white one.',
        'Add your signature — sign on white paper and photograph it. It is trimmed and whitened automatically.',
        'Press "Prepare for the form", check the green "Within limits" badges, and download.',
      ],
      faqs: [
        { q: `What is the photo size for ${e.name}?`, a: `${specLine(s.photo)} is what this preset produces. Always confirm against the current notification.` },
        { q: `What is the signature size for ${e.name}?`, a: `${specLine(s.sign)}. Sign in running hand (not capital letters) with a black or blue pen on white paper.` },
        { q: 'My signature file is too small — what do I do?', a: 'Nothing: if the file comes out under the minimum KB, the tool tops it up to the minimum without changing the picture, so the portal accepts it.' },
        { q: 'Can I do this on my phone?', a: 'Yes. Take the photos with your phone camera and use this page in your phone browser — no app needed.' },
        { q: 'Are my photo and signature uploaded?', a: 'No. Everything is processed on your device; the only thing that leaves it is the file you choose to upload to the exam portal.' },
      ],
      related: [
        { id: 'signature-resizer', text: 'signature or thumb impression only' },
        ...Object.keys(EXAMS).filter((k) => k !== key).map((k) => ({ id: EXAMS[k].slug, text: `${EXAMS[k].name} sizes` })),
        { id: 'compress-image-to-50kb', text: 'just get a photo under 50 KB' },
        { id: 'passport-photo', text: 'printable passport-size photos' },
      ],
    },
  };
}

const SSC_SIGN = {
  slug: 'ssc-signature-resizer',
  toolId: 'signature-resizer',
  toolProps: {
    presetKey: 'ssc',
    heading: 'SSC Signature Resizer',
    intro: 'Make your signature exactly what the SSC form accepts — JPG, 10–20 KB, 6 × 2 cm. It trims the empty paper and makes the background white automatically. Nothing is uploaded.',
  },
  group: 'exam',
  label: 'SSC signature',
  indexed: true,
  title: 'SSC Signature Resizer – Resize Signature to 10–20 KB JPG (6 × 2 cm)',
  h1: 'SSC Signature Resizer',
  description: 'Resize your signature for SSC CGL, CHSL, MTS and GD forms: 10–20 KB JPG, 6 × 2 cm. Auto-trims the paper and whitens the background. Free, nothing uploaded.',
  seo: {
    breadcrumb: 'SSC Signature Resizer',
    h1: 'How to resize your signature for the SSC form',
    intro: 'SSC rejects signatures outside 10–20 KB, and a signature photographed on a phone is usually far bigger — with grey paper and shadows around it. This page fixes all of that in one step.',
    body: [
      'What it does: finds your signature on the page, crops away the empty paper, flattens shadows to pure white, fits the signature into the SSC size and saves a JPG between 10 and 20 KB. If a very clean signature would come out under 10 KB, the file is topped up to the minimum without changing the picture.',
      'SSC asks for a signature in running hand — not in capital letters — with black or blue ink on white paper. A thick pen photographs better than a thin one.',
      'Doing the photo as well? The SSC Photo & Signature Resizer prepares both together.',
    ],
    steps: [
      'Sign on plain white paper and photograph it from straight above in good light.',
      'Drop the photo above — the SSC preset is already selected.',
      'Check the result: it should say "Ready to upload" with a size between 10 and 20 KB.',
      'Download the JPG and upload it to the SSC portal.',
    ],
    faqs: [
      { q: 'What is the SSC signature size?', a: '10–20 KB, JPG, about 6.0 × 2.0 cm. This page produces a 300 × 100 px JPG inside that range.' },
      { q: 'Why does the SSC portal say my signature is too small?', a: 'A clean signature compresses to just a few KB. This tool tops the file up to the 10 KB minimum so it is accepted, without changing the image.' },
      { q: 'Can I use a signature in capital letters?', a: 'No — SSC explicitly rejects signatures in capital letters. Sign the way you normally do.' },
      { q: 'Is my signature uploaded to your server?', a: 'No. It is processed in your browser and never leaves your device.' },
    ],
    related: [
      { id: 'ssc-photo-resizer', text: 'SSC photo and signature together' },
      { id: 'signature-resizer', text: 'signatures for other exams and forms' },
      { id: 'compress-image-to-20kb', text: 'any image under 20 KB' },
    ],
  },
};

/* ================================================================== PDF */

// Like the image sizes: each PDF size gets its own explanation, situations,
// tip and questions.
const PDF_SIZES = {
  100: {
    use: 'single certificates, mark sheets and ID proofs',
    intro: `100 KB is a tight limit, used by exam and government portals for one certificate at a time — a mark sheet, a caste certificate or an ID proof, usually a single page.`,
    body: [
      `100 KB holds one or two scanned pages at readable quality, or many pages of typed text. A colour A4 scan at 150 DPI is about 1240 × 1750 px — getting that under 100 KB means compressing the page image firmly, which is fine for printed text but softens photos on the page.`,
      `Where you meet it: certificate uploads on exam and recruitment portals (education, category, domicile), university verification, and state government service portals.`,
      `Start from a good scan: greyscale at 150 DPI, cropped to the paper (no scanner-lid border), one certificate per file. If you only have a phone photo of the certificate, the Document Scanner turns it into a clean, light PDF that fits 100 KB far more easily.`,
    ],
    faqs: [
      { q: 'My one-page scan is 2 MB. Can it really get to 100 KB?', a: 'Usually, yes — a scanned page is one big picture, and most of its size is detail the eye does not need. Text stays readable; if it is still too big, rescan in greyscale at 150 DPI.' },
      { q: 'Should I scan in colour or black and white for 100 KB?', a: 'Greyscale. It keeps stamps and signatures readable at a fraction of the size of a colour scan. Use colour only if the portal asks for a colour copy.' },
      { q: 'Can two certificates fit in one 100 KB PDF?', a: 'Two typed or cleanly scanned pages often fit. Merge them with Merge PDF, then compress; if they don\'t fit, upload them separately if the form allows.' },
    ],
  },
  200: {
    use: 'admission forms, income and caste certificates and bank KYC',
    intro: `200 KB fits a short document of a few pages — admission forms, income and caste certificates, and KYC documents for banks and loan applications.`,
    body: [
      `200 KB holds two to four scanned pages, or a digital PDF with a few photos in it — enough for a certificate with its back side, or a small set of ID proofs.`,
      `Where you meet it: college and school admission portals, income, caste and residence certificates, bank and loan KYC (PAN, Aadhaar, address proof), and scholarship verification documents.`,
      `When a portal wants several ID proofs in one 200 KB file, put them on as few pages as possible — for example the front and back of a card on one page — rather than one card per page. Every scanned page costs size, so fewer pages leave more bytes for readable text.`,
    ],
    faqs: [
      { q: 'How do I put the front and back of an ID card in one PDF under 200 KB?', a: 'Photograph both sides, combine them with Image to PDF (one page each, or both on one page), then compress the PDF here with the 200 KB target.' },
      { q: 'Why is my 2-page PDF bigger than a 20-page report?', a: 'Scanned pages are pictures; typed pages are text. A single colour scan can be bigger than a whole typed report — the compressor works on those pictures.' },
      { q: 'Will a compressed KYC document still be readable?', a: 'Yes. The engine keeps the highest image quality that fits 200 KB, and text that is real text in the PDF is never touched.' },
    ],
  },
  500: {
    use: 'job applications, scholarship bundles and multi-page forms',
    intro: `500 KB holds a multi-page document — a job application with several certificates, a scholarship bundle, or a long filled-in form.`,
    body: [
      `500 KB holds around five to ten scanned pages at good, readable quality — or a long typed document with some images.`,
      `Where you meet it: recruitment applications that want all education certificates in one file, scholarship applications, multi-page government forms, and rental or service agreements sent for verification.`,
      `Before compressing a bundle, clean it up. Blank back pages from a duplex scan still cost size — delete them with Remove Pages. Put the pages in the order the form lists them with Organize PDF, so the person checking it finds everything.`,
    ],
    faqs: [
      { q: 'I have 15 certificates. How do I fit them into 500 KB?', a: 'Merge them into one PDF, delete blank pages, then compress here with the 500 KB target. If it still doesn\'t fit, rescan the worst pages in greyscale — or split the bundle if the form allows more than one file.' },
      { q: 'Do blank pages add to the file size?', a: 'Scanned blank pages do — a scanner records the paper texture and shadows as a picture. Remove them before compressing.' },
      { q: 'My PDF is password-protected. Can I compress it?', a: 'Unlock it first with Unlock PDF (you need the password), then compress it here.' },
    ],
  },
  1024: {
    use: 'email attachments, tenders and portals with a 1 MB cap',
    intro: `1 MB is the most common cap for portal uploads and email-friendly PDFs: reports, tender documents, resumes with photos, and long scanned bundles.`,
    body: [
      `1 MB holds ten to twenty scanned pages, or a long report with charts and photos, at good quality.`,
      `Where you meet it: job portals and resume uploads, tender and vendor registration documents, project reports, and offices or email systems that reject large attachments.`,
      `A resume or report exported from Word or PowerPoint is normally small; when it comes out at several megabytes, the cause is almost always a full-resolution photo or slide image inside it. Compressing brings those images down to screen quality and leaves the text exactly as it was.`,
    ],
    faqs: [
      { q: 'Is 1 MB 1000 KB or 1024 KB?', a: 'Both are used. This page aims under 1024 KB; if a portal counts 1 MB as 1000 KB and still says the file is too big, type 950 KB as the target.' },
      { q: 'Why is my exported PowerPoint PDF so large?', a: 'Slides often carry full-size photos and backgrounds. Compressing shrinks those images; the slide text and layout stay the same.' },
      { q: 'Will a 1 MB PDF go through email?', a: 'Yes — practically every email service accepts attachments far larger than 1 MB. The 1 MB limit usually comes from the website or office you are sending it to.' },
    ],
  },
};
export const PDF_SIZE_PRESETS = Object.keys(PDF_SIZES).map(Number);

function pdfSizePage(kb, indexed) {
  const size = kbText(kb);
  const info = PDF_SIZES[kb];
  const others = PDF_SIZE_PRESETS.filter((k) => k !== kb);
  const how = `Drop your PDF above — "Aim for a target size" is already set to ${size}. The engine tries a lossless clean-up first, then recompresses the images inside the PDF to the highest quality that still fits. Text and fonts stay sharp and searchable.`;
  return {
    slug: `compress-pdf-to-${kbSlug(kb)}`,
    toolId: 'pdf-compressor',
    toolProps: { presetKB: kb },
    group: 'pdf-size',
    label: `PDF to ${size}`,
    indexed,
    title: kb === 1024
      ? 'Reduce PDF to 1 MB – Compress PDF Under 1 MB Online Free'
      : `Compress PDF to ${size} Online – Reduce PDF File Size to ${size}`,
    h1: kb === 1024 ? 'Compress PDF to 1 MB' : `Compress PDF to ${size}`,
    description: info
      ? `Shrink a PDF to under ${size} for ${info.use}. Text stays sharp and selectable; images are compressed only as far as needed. Free, no sign-up.`
      : `Shrink a PDF to under ${size} for an upload limit. It keeps text sharp and selectable and lowers image quality only as far as needed to fit ${size}. Free, no sign-up.`,
    seo: {
      breadcrumb: `Compress PDF to ${size}`,
      h1: `How to reduce a PDF to ${size}`,
      intro: info ? `${info.intro} ${how}` : how,
      body: [
        ...(info ? info.body : [`Any target works — the engine stops at the sharpest version that fits under ${size}.`]),
        `If it can't fit, the tool says so instead of wrecking the file. The PDF is processed over a secure connection and deleted straight away — never stored.`,
      ],
      steps: [
        'Drop your PDF onto the box above.',
        `The target is already ${size} — tap another size or type your own if the form asks for something else.`,
        'Click Compress PDF and wait a few seconds.',
        `Check the new size (it should be under ${size}) and download.`,
      ],
      faqs: [
        { q: `How do I compress a PDF to ${size}?`, a: `Upload it here — the ${size} target is already set. The engine recompresses the images inside the PDF until it fits, keeping the text as real, selectable text.` },
        ...(info ? info.faqs : []),
        { q: 'Is it safe to upload my documents?', a: 'The file travels over HTTPS, is processed on our server and deleted immediately afterwards. Nothing is kept.' },
      ],
      related: [
        { id: 'delete-pages', text: 'drop pages the form doesn\'t need' },
        { id: 'split-pdf', text: 'upload a big PDF in parts' },
        ...(kb >= 500 ? [{ id: 'organize-pdf', text: 'put the pages in order' }] : [{ id: 'merge-pdf', text: 'combine certificates into one file' }]),
        ...others.map((k) => ({ id: `compress-pdf-to-${kbSlug(k)}`, text: `when the limit is ${kbText(k)}` })),
        { id: 'image-to-pdf', text: 'turn photos into a PDF first' },
        { id: 'document-scanner', text: 'clean, small scans from phone photos' },
      ],
    },
  };
}

/* ======================================================= PDF editor vs */

// Facts about other products are kept to what their own pages and recent
// reviews state, without exact numbers where sources disagree.
const PDF_EDITOR_ALTERNATIVES = {
  slug: 'pdf-editor-alternatives',
  toolId: 'pdf-editor',
  toolProps: {},
  group: 'pdf-editor',
  label: 'PDF editor comparison',
  indexed: true,
  title: 'Free PDF Editor Alternative to Sejda, Adobe, iLovePDF & Canva',
  h1: 'Free PDF Editor — an Alternative to Sejda, Adobe, iLovePDF and Canva',
  description: 'Looking for a free alternative to the Sejda, Adobe Acrobat, iLovePDF or Canva PDF editor? FileQuick edits PDF text in its own font with no account, no task limits and no upload. Compare them side by side.',
  seo: {
    breadcrumb: 'PDF Editor Alternatives',
    h1: 'How FileQuick compares with other online PDF editors',
    intro: 'Sejda, Adobe Acrobat online, iLovePDF and Canva are all popular ways to edit a PDF online. They are good tools — this page explains plainly where FileQuick is different, so you can pick what suits the job. The editor above is the real thing: open a PDF and try it.',
    body: [
      'The biggest difference is where your PDF goes. Sejda, Adobe, iLovePDF and Canva process documents on their servers, so the file is uploaded first. FileQuick\'s PDF editor runs in your browser — the PDF never leaves your device, which matters for bank statements, ID documents and contracts.',
      'The second is limits. Free plans elsewhere ration use: Sejda\'s free tier caps documents (around 200 pages or 50 MB) and allows only a few tasks per period, and Adobe\'s free online tools allow a limited number of free transactions, with more after signing in. FileQuick has no account, no task limit and no watermark.',
      'The third is how text is edited. FileQuick rewrites the existing text inside the PDF in the document\'s own font, so the page looks untouched. Canva instead converts the PDF into a Canva design — great for redesigning, but fonts and layout can shift, and form fields don\'t carry over.',
      'Where others are stronger: Adobe Acrobat has the deepest professional features (redaction workflows, advanced forms, e-signature requests), Canva is better for redesigning a document visually, and Sejda and iLovePDF offer server-side OCR, which can make scanned PDFs searchable. For a scanned PDF in FileQuick, add text over the page or run Extract Text first.',
    ],
    compare: {
      title: 'At a glance',
      columns: ['', 'FileQuick', 'Sejda', 'Adobe Acrobat online', 'iLovePDF', 'Canva'],
      rows: [
        ['Account needed', 'No', 'No', 'For most use', 'No', 'Yes'],
        ['Free use limits', 'None', 'Tasks, pages and size capped', 'Limited free transactions', 'File size and daily limits', 'Free plan available'],
        ['Your PDF is uploaded', 'No — edited in your browser', 'Yes', 'Yes', 'Yes', 'Yes'],
        ['Edit existing text', 'Yes, in the original font', 'Yes', 'Yes', 'Yes', 'After converting to a Canva design'],
        ['Watermark on free output', 'No', 'No', 'No', 'No', 'No'],
      ],
      note: 'Based on each product\'s public pages and recent reviews; plans change, so check their sites for current limits. Sejda, Adobe Acrobat, iLovePDF and Canva are trademarks of their owners — FileQuick is not affiliated with them.',
    },
    steps: [
      'Drop your PDF into the editor at the top of this page.',
      'Click any line to change it, or add text, images, a signature, shapes or a table.',
      'Check the Changes panel, then click Apply changes.',
      'Download the edited PDF — no account, no watermark.',
    ],
    faqs: [
      { q: 'Is there a free PDF editor like Sejda without limits?', a: 'Yes — FileQuick\'s PDF editor has no hourly or daily task limit and needs no account. Your PDF stays on your device.' },
      { q: 'Is there a free alternative to the Adobe PDF editor?', a: 'For everyday edits — fixing text, adding text, images and signatures — FileQuick is free with no sign-in. Adobe Acrobat remains the choice for advanced professional workflows.' },
      { q: 'Is this the iLovePDF or Canva PDF editor?', a: 'No. FileQuick is an independent free PDF editor, not affiliated with iLovePDF, Canva, Sejda or Adobe.' },
      { q: 'Which online PDF editor is easiest to use?', a: 'That depends on the job, but FileQuick is built to need no learning: open the PDF, click the text and type. Every change is listed so you can undo it.' },
    ],
    related: [
      { id: 'pdf-editor', text: 'the free online PDF editor' },
      { id: 'fill-sign', text: 'fill in forms and add a signature' },
      { id: 'pdf-compressor', text: 'compress the edited PDF' },
      { id: 'pdf-to-word', text: 'convert to Word for big rewrites' },
    ],
  },
};

/* ================================================ name & date on photo */

const NAME_DATE = {
  slug: 'name-and-date-on-photo',
  toolId: 'exam-photo-resizer',
  toolProps: {
    presetKey: 'upsc',
    nameDate: true,
    heading: 'Add Name & Date on Photo',
    intro: 'Print your name and the date the photo was taken in a white strip under your photo — and get it to the exact size and KB the form wants. UPSC is preselected; pick any other exam above. Nothing is uploaded.',
  },
  group: 'exam',
  label: 'Name & date on photo',
  indexed: true,
  title: 'Add Name and Date on Photo Online – UPSC, NEET, SSC Photo with Name & Date',
  h1: 'Add Name & Date on Photo',
  description: 'Put your name and the date of the photo on your passport-size photo for UPSC, NEET and other exam forms — white strip, black text, exact px and KB. Free, works on your phone, nothing uploaded.',
  seo: {
    breadcrumb: 'Name & Date on Photo',
    h1: 'How to add your name and date on a photo for an exam form',
    intro: 'Some exam forms only accept a photo with the candidate’s name and the date the photo was taken printed on it — usually in a white strip at the bottom, like a studio print. This tool adds that strip for you and then brings the photo to the exact pixel size and KB range of your exam.',
    body: [
      'Who asks for it: UPSC (Civil Services, NDA, CDS, CAPF and other UPSC exams) requires the name and date of taking the photograph on the photo, and some NTA and state commission notices have asked for it too. If your notification mentions it, use this page; if it doesn’t, the regular exam presets leave the photo clean.',
      'What you get: your photo centre-cropped into the top part, and a white strip below with your name in capital letters and the date in the format you choose (DD-MM-YYYY, DD/MM/YYYY or DD.MM.YYYY). The face is never stretched — the strip is added and the photo is cropped to fit above it.',
      'Use the date the photo was actually taken. Forms ask for a recent photo (UPSC asks for one taken within the last few months), and the date is there so they can check.',
      'Everything else works like the Exam Photo & Signature Resizer: replace the background with white, crop, add your signature, and download files that are inside the KB limits.',
    ],
    steps: [
      'Pick your exam at the top (UPSC is already selected) — or Custom size and type the numbers from your notification.',
      'Add your photo. "Add name & date below the photo" is already ticked: type your name and set the date the photo was taken.',
      'Check the preview in the photo card, then press "Prepare for the form".',
      'Download the photo (and signature, if you added one) and upload it to the exam portal.',
    ],
    faqs: [
      { q: 'Which exams need the name and date on the photo?', a: 'UPSC requires it for its exams. Other exams vary by year — always follow the current notification. If it doesn’t mention a name and date, upload a plain photo.' },
      { q: 'What date should I write?', a: 'The date the photo was taken, not your date of birth or the date you fill the form.' },
      { q: 'Should the name be in capital letters?', a: 'The tool prints it in capitals, which is how studio prints are usually done and is the easiest to read at small sizes.' },
      { q: 'Will the photo still be within the KB limit?', a: 'Yes. The strip is added first, then the whole photo is sized to the exam’s pixel size and squeezed into its KB range.' },
      { q: 'Is my photo uploaded?', a: 'No. Everything happens in your browser; nothing leaves your device.' },
    ],
    related: [
      { id: 'upsc-photo-resizer', text: 'UPSC photo and signature sizes' },
      { id: 'neet-photo-resizer', text: 'NEET photo and signature sizes' },
      { id: 'ssc-photo-resizer', text: 'SSC photo and signature sizes' },
      { id: 'passport-photo', text: 'printable passport-size photos' },
    ],
  },
};

/* ============================================================== registry */

export const LANDING_PAGES = [
  ...IMAGE_SIZE_PRESETS.map((kb) => imageSizePage(kb, true)),
  ...Object.keys(EXAMS).map(examPage),
  NAME_DATE,
  SSC_SIGN,
  ...PDF_SIZE_PRESETS.map((kb) => pdfSizePage(kb, true)),
  PDF_EDITOR_ALTERNATIVES,
];

const BY_SLUG = new Map(LANDING_PAGES.map((p) => [p.slug, p]));

const SIZE_RE = /^compress-(image|pdf)-to-(\d+)(kb|mb)$/;
// sane bounds for ad-hoc sizes (anything else is a 404)
const LIMITS = { image: [1, 25 * 1024], pdf: [20, 100 * 1024] };

/**
 * The landing page for a URL slug: a registered page, or an ad-hoc size like
 * /compress-image-to-37kb (works, but noindex). null if it isn't one.
 */
export function getLandingPage(slug) {
  const s = (slug || '').toLowerCase();
  if (BY_SLUG.has(s)) return BY_SLUG.get(s);
  const m = SIZE_RE.exec(s);
  if (!m) return null;
  const kb = parseInt(m[2], 10) * (m[3] === 'mb' ? 1024 : 1);
  const [lo, hi] = LIMITS[m[1]];
  if (!(kb >= lo && kb <= hi)) return null;
  const page = m[1] === 'image' ? imageSizePage(kb, false) : pdfSizePage(kb, false);
  // canonical spelling of the size (e.g. 1024kb -> 1mb)
  return page.slug === s ? page : { ...page, redirect: page.slug };
}

/** Indexable pages of a group, for internal links. */
export const getLandingGroup = (group) => LANDING_PAGES.filter((p) => p.group === group && p.indexed);

/** What the router hands ToolWrapper for a landing page. */
export const landingPageMeta = (p) => ({
  title: p.title,
  h1: p.h1,
  description: p.description,
  robots: p.indexed ? 'index, follow' : 'noindex, follow',
  path: `/${p.slug}`,
  seoContent: { ...p.seo, path: `/${p.slug}`, seoDescription: p.description },
});
