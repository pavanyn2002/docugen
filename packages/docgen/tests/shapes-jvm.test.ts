import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import { extractSpringEndpoints } from '../src/extract/endpoints/spring.js';
import type { EndpointEntry } from '../src/types/entries.js';

const roots: string[] = [];

afterAll(async () => {
  await Promise.all(roots.map((root) => fs.rm(root, { recursive: true, force: true })));
});

async function repo(files: Record<string, string>): Promise<string> {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'docgen-shapes-jvm-'));
  roots.push(root);
  for (const [name, contents] of Object.entries(files)) {
    await fs.mkdir(path.dirname(path.join(root, name)), { recursive: true });
    await fs.writeFile(path.join(root, name), contents);
  }
  return root;
}

async function endpoints(files: Record<string, string>): Promise<readonly EndpointEntry[]> {
  return (await extractSpringEndpoints({ root: await repo(files), exclude: [] })).entries;
}

function find(entries: readonly EndpointEntry[], method: string, routePath: string): EndpointEntry {
  const entry = entries.find((item) => item.method === method && item.path === routePath);
  if (entry === undefined) throw new Error(`no ${method} ${routePath} in ${entries.map((item) => `${item.method} ${item.path}`).join(', ')}`);
  return entry;
}

const JAVA_CONTROLLER = [
  'package app.web;',
  'import app.dto.CreateUser;',
  'import app.dto.UserView;',
  'import java.util.List;',
  'import org.springframework.http.ResponseEntity;',
  'import org.springframework.web.bind.annotation.*;',
  '@RestController',
  '@RequestMapping("/users")',
  'class UserController {',
  '  @PostMapping public ResponseEntity<UserView> create(@RequestBody CreateUser body) { return null; }',
  '  @GetMapping public List<UserView> list() { return null; }',
  '  @PutMapping("/{id}") public UserView put(@RequestBody app.dto.Point point) { return null; }',
  '  @PatchMapping("/{id}") public Paged<UserView> page(@RequestBody External ext) { return null; }',
  '}',
].join('\n');

describe('Java shape fields', () => {
  it('reads fields, wire names, validation, nullability, lists and nested shapes', async () => {
    const entries = await endpoints({
      'src/main/java/app/web/UserController.java': JAVA_CONTROLLER,
      'src/main/java/app/dto/CreateUser.java': [
        'package app.dto;',
        'import com.fasterxml.jackson.annotation.*;',
        'import jakarta.validation.constraints.*;',
        'import java.util.*;',
        '@JsonIgnoreProperties({"internalNote"})',
        'public class CreateUser extends BaseRequest {',
        '  @NotBlank @JsonProperty("user_name") private String name;',
        '  @NotNull private Integer age;',
        '  @Nullable private String nickname;',
        '  private List<Address> addresses;',
        '  private String[] tags;',
        '  private byte[] avatar;',
        '  private Optional<Address> billing;',
        '  @JsonIgnore private String password;',
        '  private transient String cache;',
        '  private static final long serialVersionUID = 1L;',
        '  private String internalNote;',
        '  @JsonProperty(value = "email_address", required = true) private String email;',
        '  public String getDisplayName() { return name; }',
        '  public String getName() { return name; }',
        '}',
      ].join('\n'),
      'src/main/java/app/dto/BaseRequest.java': 'package app.dto;\npublic abstract class BaseRequest { private String requestId; }\n',
      'src/main/java/app/dto/Address.java': 'package app.dto;\npublic class Address { private String city; }\n',
      'src/main/java/app/dto/UserView.java': [
        'package app.dto;',
        'import com.fasterxml.jackson.annotation.JsonInclude;',
        '@JsonInclude(JsonInclude.Include.NON_NULL)',
        'public class UserView extends org.springframework.hateoas.RepresentationModel<UserView> { private Long id; }',
      ].join('\n'),
      'src/main/java/app/dto/Point.java': 'package app.dto;\npublic record Point(@NotNull int x, @com.fasterxml.jackson.annotation.JsonProperty("y_axis") int y) {}\n',
    });

    const create = find(entries, 'POST', '/users');
    expect(create.requestShape).toMatchObject({ name: 'CreateUser', kind: 'java', fieldsComplete: true });
    expect(create.requestShape?.fields).toEqual([
      { name: 'requestId', type: 'String', optional: true },
      { name: 'user_name', type: 'String' },
      { name: 'age', type: 'Integer' },
      { name: 'nickname', type: 'String', optional: true, nullable: true },
      { name: 'addresses', type: 'List<Address>', optional: true, list: true, shape: 'Address' },
      { name: 'tags', type: 'String[]', optional: true, list: true },
      { name: 'avatar', type: 'byte[]', optional: true },
      { name: 'billing', type: 'Optional<Address>', optional: true, nullable: true, shape: 'Address' },
      { name: 'email_address', type: 'String' },
      { name: 'displayName', type: 'String', optional: true },
    ]);
    // A superclass outside the repository: the fields listed are a subset. @JsonInclude(NON_NULL) makes them optional.
    expect(create.responseShape).toMatchObject({ name: 'UserView', fieldsComplete: false, fields: [{ name: 'id', type: 'Long', optional: true }] });
    // A collection is not a declaration: it keeps its name only.
    const list = find(entries, 'GET', '/users');
    expect(list.responseShape?.name).toBe('List<UserView>');
    expect(list.responseShape?.fields).toBeUndefined();
    // Records, a qualified name, and primitives.
    expect(find(entries, 'PUT', '/users/{id}').requestShape).toMatchObject({
      name: 'app.dto.Point',
      fieldsComplete: true,
      fields: [{ name: 'x', type: 'int' }, { name: 'y_axis', type: 'int', optional: true }],
    });
    // A type not declared in the repository has no fields (absent, never empty).
    const patch = find(entries, 'PATCH', '/users/{id}');
    expect(patch.requestShape).toEqual({ name: 'External', kind: 'java' });
  });

  it('resolves the import over a same-named class elsewhere and leaves ambiguous names unread', async () => {
    const entries = await endpoints({
      'a/web/C.java': 'package a.web;\nimport a.one.Dto;\n@RestController class C { @PostMapping("/x") Dto x(@RequestBody Dto d) { return d; } @PostMapping("/y") void y(@RequestBody Other o) {} }',
      'a/one/Dto.java': 'package a.one;\npublic class Dto { String one; }',
      'a/two/Dto.java': 'package a.two;\npublic class Dto { String two; }',
      'a/one/Other.java': 'package a.one;\npublic class Other { String a; }',
      'a/two/Other.java': 'package a.two;\npublic class Other { String b; }',
    });
    expect(find(entries, 'POST', '/x').requestShape?.fields).toEqual([{ name: 'one', type: 'String', optional: true }]);
    expect(find(entries, 'POST', '/y').requestShape?.fields).toBeUndefined();
  });

  it('applies @JsonNaming, stops at inheritance cycles and marks polymorphic bases incomplete', async () => {
    const entries = await endpoints({
      'w/C.java': 'package w;\n@RestController class C { @PostMapping("/a") void a(@RequestBody Snake s) {} @PostMapping("/b") void b(@RequestBody Loop l) {} @PostMapping("/c") void c(@RequestBody Animal a) {} @PostMapping("/d") void d(@RequestBody Upper u) {} }',
      'w/Upper.java': 'package w;\n@JsonNaming(PropertyNamingStrategies.UpperSnakeCaseStrategy.class)\nclass Upper { String firstName; }',
      'w/Snake.java': 'package w;\n@JsonNaming(PropertyNamingStrategies.SnakeCaseStrategy.class)\nclass Snake { String firstName; @JsonProperty("Z") String lastName; }',
      'w/Loop.java': 'package w;\nclass Loop extends Pool { Loop next; }\nclass Pool extends Loop { String p; }',
      'w/Animal.java': 'package w;\n@JsonTypeInfo(use = JsonTypeInfo.Id.NAME)\n@JsonSubTypes({})\nabstract class Animal { String name; @JsonUnwrapped Extra extra; }',
    });
    expect(find(entries, 'POST', '/a').requestShape?.fields?.map((field) => field.name)).toEqual(['first_name', 'Z']);
    expect(find(entries, 'POST', '/d').requestShape?.fields?.map((field) => field.name)).toEqual(['FIRST_NAME']);
    const loop = find(entries, 'POST', '/b').requestShape;
    expect(loop?.fields?.map((field) => field.name)).toEqual(['p', 'next']);
    expect(loop?.fields?.[1]).toMatchObject({ shape: 'Loop' });
    expect(loop?.fieldsComplete).toBe(false);
    expect(find(entries, 'POST', '/c').requestShape).toMatchObject({ fieldsComplete: false, fields: [{ name: 'name' }] });
  });
});

describe('JVM non-null rules', () => {
  it('lets validation reject null on a Kotlin T?, and keeps a Lombok @NonNull field optional', async () => {
    const entries = await endpoints({
      'k/Api.kt': ['package k', '@RestController', 'class Api {', '  @PostMapping("/k")', '  fun k(@RequestBody b: Body): String = ""', '}'].join('\n'),
      'k/Body.kt': ['package k', 'class Body {', '  @NotNull(message = "x")', '  var title: String? = ""', '', '  var tags: List<String> = listOf()', '}'].join('\n'),
      'j/C.java': 'package j;\n@RestController class C { @PostMapping("/j") void j(@RequestBody Bulk b) {} }\nclass Bulk { @NonNull private String env; private String[] names; }',
    });
    expect(find(entries, 'POST', '/k').requestShape?.fields).toEqual([
      { name: 'title', type: 'String?' },
      { name: 'tags', type: 'List<String>', optional: true, list: true },
    ]);
    expect(find(entries, 'POST', '/j').requestShape?.fields).toEqual([
      { name: 'env', type: 'String', optional: true },
      { name: 'names', type: 'String[]', optional: true, list: true },
    ]);
  });
});

describe('Kotlin shape fields', () => {
  it('reads data classes: constructor properties, nullability, defaults, use-site annotations', async () => {
    const entries = await endpoints({
      'src/main/kotlin/app/Api.kt': [
        'package app',
        'import app.model.NewArticle as Draft',
        '@RestController',
        'class Api {',
        '  @PostMapping("/articles")',
        '  fun create(@RequestBody body: Draft): ResponseEntity<ArticleView> = TODO()',
        '}',
      ].join('\n'),
      'src/main/kotlin/app/model/NewArticle.kt': [
        'package app.model',
        'data class NewArticle(',
        '  @JsonProperty("title_text") val title: String,',
        '  val description: String?,',
        '  @field:NotBlank val body: String = "",',
        '  val tagList: List<String> = emptyList(),',
        '  val author: Author?,',
        '  private val secret: String,',
        '  plain: Int,',
        ') : Base(), Marker {',
        '  var slug: String? = null',
        '  @JsonIgnore val hidden: String = ""',
        '  private val p: Int = 1',
        '}',
        'open class Base { val createdBy: String? = null }',
        'data class Author(val name: String)',
      ].join('\n'),
      'src/main/kotlin/app/ArticleView.kt': 'package app\nclass ArticleView(val id: Long, val tags: Array<String>, val extra: Map<String, Int>?) : ExternalBase()\n',
    });
    const entry = find(entries, 'POST', '/articles');
    expect(entry.requestShape).toMatchObject({ name: 'Draft', kind: 'kotlin', fieldsComplete: true });
    expect(entry.requestShape?.fields).toEqual([
      { name: 'createdBy', type: 'String?', optional: true, nullable: true },
      { name: 'title_text', type: 'String' },
      { name: 'description', type: 'String?', optional: true, nullable: true },
      { name: 'body', type: 'String' },
      { name: 'tagList', type: 'List<String>', optional: true, list: true },
      { name: 'author', type: 'Author?', optional: true, nullable: true, shape: 'Author' },
      { name: 'slug', type: 'String?', optional: true, nullable: true },
    ]);
    expect(entry.responseShape).toMatchObject({
      name: 'ArticleView',
      fieldsComplete: false,
      fields: [
        { name: 'id', type: 'Long' },
        { name: 'tags', type: 'Array<String>', list: true },
        // A response: Jackson writes a null property, so nullable does not mean optional.
        { name: 'extra', type: 'Map<String, Int>?', nullable: true },
      ],
    });
  });
});
