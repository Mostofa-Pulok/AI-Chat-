import React from 'react';

export function renderWhatsAppFormattedText(text: string): React.ReactNode {
  const lines = text.split('\n');
  // Match single *bold* segments including when followed by Bengali danda (। / ॥), hyphens (-এ), slashes, or punctuation
  const boldRegex =
    /(^|[\s"'(\[>])\*([^\s*](?:[^*]*?[^\s*])?)\*(?=$|[\s.,!?;:\u0964\u0965)"'\]\-—–/])/g;

  return lines.map((line, lineIdx) => {
    const nodes: React.ReactNode[] = [];
    let lastIndex = 0;
    let match: RegExpExecArray | null;
    boldRegex.lastIndex = 0;

    while ((match = boldRegex.exec(line)) !== null) {
      const prefix = match[1];
      const boldText = match[2];
      const matchStart = match.index;
      if (matchStart > lastIndex) {
        nodes.push(
          <React.Fragment key={`t-${lastIndex}`}>
            {line.slice(lastIndex, matchStart)}
          </React.Fragment>,
        );
      }
      if (prefix) {
        nodes.push(
          <React.Fragment key={`p-${matchStart}`}>{prefix}</React.Fragment>,
        );
      }
      const isNlsAlert = boldText === 'NLS';
      nodes.push(
        <strong
          key={`b-${matchStart}`}
          className={
            isNlsAlert ? 'font-bold text-red-600' : 'font-bold text-slate-900'
          }
        >
          {boldText}
        </strong>,
      );
      lastIndex = matchStart + match[0].length;
    }

    if (lastIndex < line.length) {
      nodes.push(
        <React.Fragment key={`e-${lastIndex}`}>
          {line.slice(lastIndex)}
        </React.Fragment>,
      );
    }

    return (
      <React.Fragment key={lineIdx}>
        {nodes}
        {lineIdx < lines.length - 1 && <br />}
      </React.Fragment>
    );
  });
}
