// Shared FAQ — rendered on the homepage and on /faq, and emitted as
// FAQPage JSON-LD for search engines. Keep answers plain-text (the JSON-LD
// needs a string) and factual.

export const FAQS = [
  {
    q: 'Is FileQuick free?',
    a: 'Yes. Every tool is completely free — no sign-up, no watermarks, and no limit on how many files you process.',
  },
  {
    q: 'Do my files get uploaded to a server?',
    a: 'Most tools run entirely in your browser, so your images and PDFs never leave your device. A few conversions (Word, Excel and PowerPoint to or from PDF, and AI upscaling) need our server: the file is sent over an encrypted connection, converted in a temporary folder and deleted as soon as the result is returned.',
  },
  {
    q: 'Do I need to create an account?',
    a: 'No account is needed. Open any tool and start using it right away.',
  },
  {
    q: 'Does FileQuick work on a phone or tablet?',
    a: 'Yes. FileQuick works in any modern browser on phones, tablets, laptops and desktops — the layout adapts to your screen.',
  },
  {
    q: 'Is there a file size limit?',
    a: 'On the website you can use PDFs up to 100 MB for page tools like merge and split, images up to 30 MB, and Word, Excel or PowerPoint files up to 20–25 MB for conversion. The free Windows desktop app takes bigger files, because nothing is uploaded.',
  },
  {
    q: 'Will there be a watermark on my files?',
    a: 'Never. FileQuick does not add watermarks to anything you download.',
  },
  {
    q: 'Which file formats are supported?',
    a: 'Images: JPG, PNG, WebP, GIF and BMP. Documents: PDF, plus Word, Excel, PowerPoint and plain text for the conversion tools.',
  },
  {
    q: 'Is FileQuick safe and private?',
    a: 'Yes. Most files are processed on your own device, and the few that go to our server for conversion are deleted right after. Nothing is stored and no account is needed.',
  },
  {
    q: 'Can I use FileQuick offline?',
    a: 'Once a tool page has loaded, most tools keep working even if your connection drops, because the processing runs on your device. For fully offline use, install the free Windows desktop app.',
  },
  {
    q: 'How do I report a bug or request a feature?',
    a: 'Head to the Contact page and send us an email — we usually reply within a couple of days.',
  },
];
