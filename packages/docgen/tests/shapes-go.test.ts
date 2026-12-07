import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import { extractGoEndpoints } from '../src/extract/endpoints/go-http.js';
import type { EndpointEntry } from '../src/types/entries.js';

const roots: string[] = [];

afterAll(async () => {
  await Promise.all(roots.map((root) => fs.rm(root, { recursive: true, force: true })));
});

async function endpoints(files: Record<string, string>): Promise<readonly EndpointEntry[]> {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'docgen-shapes-go-'));
  roots.push(root);
  for (const [name, contents] of Object.entries(files)) {
    await fs.mkdir(path.dirname(path.join(root, name)), { recursive: true });
    await fs.writeFile(path.join(root, name), contents);
  }
  return (await extractGoEndpoints({ root, exclude: [] })).entries;
}

function find(entries: readonly EndpointEntry[], method: string, routePath: string): EndpointEntry {
  const entry = entries.find((item) => item.method === method && item.path === routePath);
  if (entry === undefined) throw new Error(`no ${method} ${routePath} in ${entries.map((item) => `${item.method} ${item.path}`).join(', ')}`);
  return entry;
}

const MAIN = [
  'package main',
  'import (',
  '  "net/http"',
  '  "github.com/gin-gonic/gin"',
  '  "example.com/app/internal/form"',
  '  ext "github.com/other/lib"',
  ')',
  'type Reply struct {',
  '  ID   int    `json:"id"`',
  '  Note string `json:"note,omitempty"`',
  '}',
  'func create(c *gin.Context) {',
  '  var req form.Login',
  '  if err := c.ShouldBindJSON(&req); err != nil { return }',
  '  c.JSON(http.StatusOK, Reply{})',
  '}',
  'func update(c *gin.Context) {',
  '  var req ext.Thing',
  '  _ = c.ShouldBindJSON(&req)',
  '  var out []Reply',
  '  c.JSON(200, out)',
  '}',
  'func custom(c *gin.Context) {',
  '  var req form.Custom',
  '  _ = c.ShouldBindJSON(&req)',
  '}',
  'func main() {',
  '  r := gin.Default()',
  '  r.POST("/login", create)',
  '  r.PUT("/things", update)',
  '  r.POST("/custom", custom)',
  '}',
].join('\n');

const FORM = [
  'package form',
  'import (',
  '  "time"',
  '  m "example.com/app/internal/model"',
  '  "gorm.io/gorm"',
  ')',
  'type Login struct {',
  '  m.Base',
  '  *Audit `json:"audit,omitempty"`',
  '  Name string `json:"name" binding:"required"`',
  '  Email, Phone string `json:"contact"`',
  '  Password string `form:"password" validate:"required,min=8"`',
  '  Tags []string `json:"tags,omitempty"`',
  '  When *time.Time',
  '  Addresses []*m.Address `json:"addresses"`',
  '  hidden int',
  '  Raw []byte `json:"raw"`',
  '  Secret string `json:"-"`',
  '  Dash string `json:"-,"`',
  '  Grid [3]int',
  '}',
  'type Audit struct { By string `json:"by"` }',
  'type Custom struct { gorm.Model; A int }',
  'func (c *Custom) UnmarshalJSON(b []byte) error { return nil }',
].join('\n');

const MODEL = [
  'package model',
  'type Base struct {',
  '  ID   uint   `json:"id"`',
  '  Name string `json:"name"`',
  '  inner',
  '}',
  'type inner struct { Version int `json:"version,omitempty"` }',
  'type Address struct { City string `json:"city"` }',
].join('\n');

describe('Go shape fields', () => {
  it('reads json tags, binding rules, pointers, slices, embedded structs and nested shapes', async () => {
    const entries = await endpoints({
      'go.mod': 'module example.com/app\n',
      'cmd/main.go': MAIN,
      'internal/form/login.go': FORM,
      'internal/model/base.go': MODEL,
    });
    const login = find(entries, 'POST', '/login');
    expect(login.requestShape).toMatchObject({ name: 'form.Login', kind: 'go', fieldsComplete: true });
    expect(login.requestShape?.fields).toEqual([
      // Base is embedded untagged: its fields are promoted; its `name` loses to the outer tagged one at depth 0.
      { name: 'id', type: 'uint', optional: true },
      { name: 'version', type: 'int', optional: true },
      { name: 'audit', type: '*Audit', optional: true, nullable: true, shape: 'Audit' },
      { name: 'name', type: 'string' },
      // Email and Phone share the tag `contact` at the same depth: encoding/json drops both.
      { name: 'Password', type: 'string' },
      { name: 'tags', type: '[]string', optional: true, list: true },
      { name: 'When', type: '*time.Time', optional: true, nullable: true },
      { name: 'addresses', type: '[]*m.Address', optional: true, list: true, shape: 'm.Address' },
      { name: 'raw', type: '[]byte', optional: true },
      { name: '-', type: 'string', optional: true },
      { name: 'Grid', type: '[3]int', optional: true, list: true },
    ]);
    // A response: only omitempty makes a field optional.
    expect(login.responseShape).toMatchObject({
      name: 'Reply',
      fieldsComplete: true,
      fields: [{ name: 'id', type: 'int' }, { name: 'note', type: 'string', optional: true }],
    });
    const things = find(entries, 'PUT', '/things');
    // Outside the repository: name only.
    expect(things.requestShape).toEqual({ name: 'ext.Thing', kind: 'go' });
    // A custom UnmarshalJSON and an embedded type from another module: incomplete.
    const custom = find(entries, 'POST', '/custom');
    expect(custom.requestShape).toMatchObject({ fieldsComplete: false, fields: [{ name: 'A', type: 'int', optional: true }] });
  });

  it('reads a qualified shape whose declaring file the endpoint reader already located', async () => {
    const entries = await endpoints({
      'main.go': [
        'package main',
        'import (',
        '  "github.com/gin-gonic/gin"',
        '  "example.com/app/vision"',
        ')',
        'func h(c *gin.Context) { c.JSON(200, vision.Reply{}) }',
        'func main() { r := gin.New(); r.GET("/v", h) }',
      ].join('\n'),
      // Imports net/http, so the endpoint reader parses it and sets the shape's source.
      'vision/reply.go': 'package vision\nimport "net/http"\nvar _ = http.StatusOK\ntype Reply struct { Code int `json:"code,omitempty"` }\n',
    });
    expect(find(entries, 'GET', '/v').responseShape).toMatchObject({
      name: 'vision.Reply',
      source: { file: 'vision/reply.go' },
      fields: [{ name: 'code', type: 'int', optional: true }],
    });
  });

  it('reads an anonymous struct declared in the handler', async () => {
    const entries = await endpoints({
      'main.go': [
        'package main',
        'import "github.com/gin-gonic/gin"',
        'type Label struct { Name string `json:"name"` }',
        'func h(c *gin.Context) {',
        '  var req struct {',
        '    Role   *string `json:"role" binding:"required"`',
        '    Labels []Label  `json:"labels"`',
        '  }',
        '  _ = c.ShouldBindJSON(&req)',
        '}',
        'func main() { r := gin.New(); r.PATCH("/n", h) }',
      ].join('\n'),
    });
    expect(find(entries, 'PATCH', '/n').requestShape).toMatchObject({
      fieldsComplete: true,
      fields: [
        { name: 'role', type: '*string', nullable: true },
        { name: 'labels', type: '[]Label', optional: true, list: true, shape: 'Label' },
      ],
    });
  });

  it('follows a defined type and stops at an embedding cycle', async () => {
    const entries = await endpoints({
      'main.go': [
        'package main',
        'import "github.com/gin-gonic/gin"',
        'type Node struct { *Node; Value int `json:"value"`; Children []Node `json:"children"` }',
        'type Payload Node',
        'func h(c *gin.Context) { var p Payload; _ = c.BindJSON(&p) }',
        'func main() { r := gin.New(); r.POST("/n", h) }',
      ].join('\n'),
    });
    const shape = find(entries, 'POST', '/n').requestShape;
    expect(shape).toMatchObject({ name: 'Payload', fieldsComplete: true });
    expect(shape?.fields).toEqual([
      { name: 'value', type: 'int', optional: true },
      { name: 'children', type: '[]Node', optional: true, list: true, shape: 'Node' },
    ]);
  });
});
