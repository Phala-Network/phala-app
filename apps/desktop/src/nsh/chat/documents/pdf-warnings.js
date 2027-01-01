// Stands before pdf.js's own worker in the file that is shipped (scripts/stage-chat.mjs). Where a
// part of a page is left out, such as a picture that is too large or damaged, pdf.js only warns in
// the console, and the page looks whole. This tells the thread around it, without what the warning says.
console.warn = (text) => {
  if (/image|jpe?g|jpx|jbig|ccitt|ignoring|unsupported|unable to|not available|failed to (?:parse|compile) font|translateFont|loadFont|invalid stream|empty ".*" stream/i.test(text) && !/getTextContent|font program|"Length1"|xref|endobj|startxref/i.test(text)) postMessage({ leftOut: true });
};
