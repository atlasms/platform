// An XML document as a small element tree, parsed STRICTLY (EP-32.3; integration-feeds.md §6.2).
//
// `saxes` is a non-validating, namespace-unaware strict parser: a document that is not well-formed
// is an error, whole — a mapping is never run over half a feed. It does not fetch external DTDs and
// does not expand entities a DOCTYPE declares (an undefined entity is an error), and a document that
// DECLARES any is refused before parsing, so neither XXE nor an expansion bomb can happen. Element
// and attribute names are kept as written, prefix included (`media:content`): the paths match them
// literally.

import { SaxesParser } from 'saxes';

export interface XmlElement {
  name: string;
  attributes: Record<string, string>;
  /** Text (CDATA included) and child elements, in document order. */
  children: (string | XmlElement)[];
}

/** More than this many elements is not a feed a person maps by hand. */
export const XML_ELEMENTS_MAX = 200_000;

export class XmlDocumentError extends Error {}

export function parseXml(text: string): XmlElement {
  if (/<!ENTITY/i.test(text)) {
    throw new XmlDocumentError('the document declares entities (<!ENTITY …>), which are refused');
  }
  const parser = new SaxesParser({ xmlns: false });
  const stack: XmlElement[] = [];
  let root: XmlElement | undefined;
  let count = 0;
  let failure: Error | undefined;

  parser.on('error', (err) => {
    failure ??= err;
  });
  parser.on('opentag', (tag) => {
    count += 1;
    if (count > XML_ELEMENTS_MAX) {
      failure ??= new XmlDocumentError(`the document has more than ${XML_ELEMENTS_MAX} elements`);
      return;
    }
    // A null-prototype record: an attribute named `__proto__` is just an attribute.
    const attributes: Record<string, string> = Object.create(null) as Record<string, string>;
    for (const [name, value] of Object.entries(tag.attributes)) {
      attributes[name] = String(value);
    }
    const element: XmlElement = { name: tag.name, attributes, children: [] };
    const parent = stack.at(-1);
    if (parent) parent.children.push(element);
    else root = element;
    stack.push(element);
  });
  parser.on('closetag', () => {
    stack.pop();
  });
  const onText = (t: string) => {
    const parent = stack.at(-1);
    if (parent) parent.children.push(t);
  };
  parser.on('text', onText);
  parser.on('cdata', onText);

  try {
    parser.write(text).close();
  } catch (err) {
    failure ??= err as Error;
  }
  if (failure) {
    throw failure instanceof XmlDocumentError
      ? failure
      : new XmlDocumentError(`the document is not well-formed XML: ${failure.message}`);
  }
  if (!root) throw new XmlDocumentError('the document has no root element');
  return root;
}
