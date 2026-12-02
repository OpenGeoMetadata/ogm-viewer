// happy-dom defines document.body on a parent of window.Document, so the getter is missing from
// Document.prototype itself. MapLibre reads it from there to sanitize attribution HTML.
if (typeof Document !== 'undefined' && !Object.getOwnPropertyDescriptor(Document.prototype, 'body')) {
  let proto = Object.getPrototypeOf(Document.prototype);
  while (proto && !Object.getOwnPropertyDescriptor(proto, 'body')) proto = Object.getPrototypeOf(proto);
  if (proto) Object.defineProperty(Document.prototype, 'body', Object.getOwnPropertyDescriptor(proto, 'body')!);
}

export {};
