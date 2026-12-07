import { beforeAll, describe, expect, it } from 'vitest';
import { methodsOfView } from '../src/extract/endpoints/django.js';
import { loadGrammar } from '../src/parse/tree-sitter.js';

// `@api_view` decorators are read from a WebAssembly syntax tree. methodsOfView
// is synchronous, so the grammar is loaded once, asynchronously, beforehand,
// as extractDjangoEndpoints does.
beforeAll(async () => {
  await loadGrammar('python');
});

describe('Django view decorator ownership', () => {
  it('reads the decorator attached to the requested function without crossing another definition', () => {
    const source = "@api_view(['POST'])\ndef create(): pass\n\n@api_view(['GET', 'GET'])\n@permission_classes([Public])\nasync def list_items(): pass\n";
    expect(methodsOfView(source, 'create')).toEqual(['POST']);
    expect(methodsOfView(source, 'list_items')).toEqual(['GET']);
  });

  it('does not transfer an unrelated decorator to an undecorated view', () => {
    expect(methodsOfView("@api_view(['GET'])\ndef list_items(): pass\ndef plain(): pass\n", 'plain')).toEqual([]);
  });

  it('keeps multiline permission decorators attached to the same function', () => {
    const source = "@api_view(['POST'])\n@permission_classes([\n    IsAuthenticated,\n])\ndef create(request): pass\n";
    expect(methodsOfView(source, 'create')).toEqual(['POST']);
  });

  it.each(['class', 'def', '\nclass Pretend:\n', '\ndef pretend():\n'])('ignores declaration keywords inside decorator strings: %j', (label) => {
    const source = `@api_view(['POST'])\n@label(${JSON.stringify(label)})\ndef create(request): pass\n`;
    expect(methodsOfView(source, 'create')).toEqual(['POST']);
  });
});
