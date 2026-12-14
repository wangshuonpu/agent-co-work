type AlignType = 'left' | 'right' | 'center' | null;

interface MdastNode {
  type: string;
  value?: string;
  align?: AlignType[];
  children?: MdastNode[];
}

function isBlankCell(nodes: MdastNode[]): boolean {
  return nodes.every((node) => node.type === 'text' && !(node.value ?? '').trim());
}

function trimCell(nodes: MdastNode[]): MdastNode[] {
  const result = nodes.map((node) => (node.type === 'text' ? { ...node } : node));
  while (result.length > 0 && result[0].type === 'text') {
    const trimmed = (result[0].value ?? '').replace(/^\s+/, '');
    if (trimmed) {
      result[0].value = trimmed;
      break;
    }
    result.shift();
  }
  while (result.length > 0 && result[result.length - 1].type === 'text') {
    const trimmed = (result[result.length - 1].value ?? '').replace(/\s+$/, '');
    if (trimmed) {
      result[result.length - 1].value = trimmed;
      break;
    }
    result.pop();
  }
  return result;
}

function splitParagraphIntoLines(children: MdastNode[]): MdastNode[][] {
  const lines: MdastNode[][] = [[]];
  for (const node of children) {
    if (node.type === 'text' && typeof node.value === 'string') {
      const parts = node.value.split(/\r?\n/);
      for (let i = 0; i < parts.length; i++) {
        if (i > 0) lines.push([]);
        if (parts[i]) lines[lines.length - 1].push({ type: 'text', value: parts[i] });
      }
    } else if (node.type === 'break') {
      lines.push([]);
    } else {
      lines[lines.length - 1].push(node);
    }
  }
  return lines;
}

function lineHasPipe(line: MdastNode[]): boolean {
  return line.some((node) => node.type === 'text' && (node.value ?? '').includes('|'));
}

function parseDelimiterRow(line: MdastNode[]): AlignType[] | null {
  if (line.length === 0 || !line.every((node) => node.type === 'text')) return null;
  const raw = line.map((node) => node.value ?? '').join('').trim();
  if (!raw.includes('|')) return null;
  const stripped = raw.replace(/^\|/, '').replace(/\|$/, '');
  const parts = stripped.split('|');
  if (parts.length === 0) return null;
  const align: AlignType[] = [];
  for (const part of parts) {
    const cell = part.trim();
    if (!/^:?-+:?$/.test(cell)) return null;
    const left = cell.startsWith(':');
    const right = cell.endsWith(':');
    align.push(left && right ? 'center' : left ? 'left' : right ? 'right' : null);
  }
  return align;
}

function splitRowCells(line: MdastNode[]): MdastNode[][] | null {
  if (!lineHasPipe(line)) return null;
  const cells: MdastNode[][] = [[]];
  for (const node of line) {
    if (node.type === 'text' && typeof node.value === 'string') {
      const parts = node.value.split('|');
      for (let i = 0; i < parts.length; i++) {
        if (i > 0) cells.push([]);
        if (parts[i]) cells[cells.length - 1].push({ type: 'text', value: parts[i] });
      }
    } else {
      cells[cells.length - 1].push(node);
    }
  }
  if (cells.length > 1 && isBlankCell(cells[0])) cells.shift();
  if (cells.length > 1 && isBlankCell(cells[cells.length - 1])) cells.pop();
  return cells.map(trimCell);
}

function buildParagraph(lines: MdastNode[][]): MdastNode | null {
  const children: MdastNode[] = [];
  for (let i = 0; i < lines.length; i++) {
    if (i > 0) children.push({ type: 'text', value: '\n' });
    children.push(...lines[i]);
  }
  if (children.length === 0 || isBlankCell(children)) return null;
  return { type: 'paragraph', children };
}

function makeTableRow(cells: MdastNode[][], columnCount: number): MdastNode {
  const rowCells: MdastNode[] = [];
  for (let c = 0; c < columnCount; c++) {
    rowCells.push({
      type: 'tableCell',
      children: c < cells.length ? cells[c] : [],
    });
  }
  return { type: 'tableRow', children: rowCells };
}

function transformParagraph(node: MdastNode): MdastNode[] {
  if (!node.children || node.children.length === 0) return [node];
  const lines = splitParagraphIntoLines(node.children);
  if (lines.length < 2) return [node];

  const output: MdastNode[] = [];
  let buffer: MdastNode[][] = [];
  let foundTable = false;
  let i = 0;

  while (i < lines.length) {
    const align = i + 1 < lines.length ? parseDelimiterRow(lines[i + 1]) : null;
    const headerCells = align ? splitRowCells(lines[i]) : null;

    if (align && headerCells && headerCells.length === align.length) {
      foundTable = true;
      if (buffer.length > 0) {
        const para = buildParagraph(buffer);
        if (para) output.push(para);
        buffer = [];
      }
      const rows: MdastNode[] = [makeTableRow(headerCells, align.length)];
      let j = i + 2;
      while (j < lines.length) {
        if (isBlankCell(lines[j])) break;
        const bodyCells = splitRowCells(lines[j]);
        if (!bodyCells) break;
        rows.push(makeTableRow(bodyCells, align.length));
        j++;
      }
      output.push({ type: 'table', align, children: rows });
      i = j;
    } else {
      buffer.push(lines[i]);
      i++;
    }
  }

  if (!foundTable) return [node];
  if (buffer.length > 0) {
    const para = buildParagraph(buffer);
    if (para) output.push(para);
  }
  return output;
}

function transformContainer(node: MdastNode): void {
  if (!Array.isArray(node.children)) return;
  const next: MdastNode[] = [];
  for (const child of node.children) {
    if (child.type === 'paragraph') {
      next.push(...transformParagraph(child));
    } else {
      transformContainer(child);
      next.push(child);
    }
  }
  node.children = next;
}

export function remarkGfmTables() {
  return (tree: MdastNode) => {
    transformContainer(tree);
  };
}
