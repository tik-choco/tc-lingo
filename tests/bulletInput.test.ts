import { describe, expect, it } from "vitest";
import { bulletTextIsEmpty, continueBulletOnEnter, stripTrailingEmptyBullet } from "../src/lib/bulletInput";

describe("continueBulletOnEnter", () => {
  it.each(["- First", "• First", "* First"])("continues %s with a canonical marker", (value) => {
    expect(continueBulletOnEnter(value, value.length, value.length)).toEqual({
      value: value + "\n- ", cursor: value.length + 3,
    });
  });

  it("preserves indentation and subsequent lines", () => {
    const value = "Intro\n   * First\nOutro";
    const cursor = value.indexOf("\nOutro");
    expect(continueBulletOnEnter(value, cursor, cursor)).toEqual({
      value: "Intro\n   * First\n   - \nOutro", cursor: cursor + 6,
    });
  });

  it("splits a bullet at the caret", () => {
    expect(continueBulletOnEnter("- FirstSecond", 7, 7)).toEqual({
      value: "- First\n- Second", cursor: 10,
    });
  });

  it("replaces a selection, including across lines", () => {
    const value = "- First\n- Second";
    expect(continueBulletOnEnter(value, 2, value.indexOf("Second"))).toEqual({
      value: "- \n- Second", cursor: 5,
    });
    expect(continueBulletOnEnter("- A unwanted B", 3, 13)).toEqual({
      value: "- A\n- B", cursor: 6,
    });
  });

  it.each(["-", "- ", "   -   ", "• ", "* ", "•", "*"])("exits an empty bullet %j", (value) => {
    expect(continueBulletOnEnter(value, value.length, value.length)).toEqual({ value: "", cursor: 0 });
  });

  it("exits an empty bullet without removing its line break or neighbors", () => {
    const value = "- First\n  - \n- Last";
    expect(continueBulletOnEnter(value, value.indexOf("\n- Last"), value.indexOf("\n- Last"))).toEqual({
      value: "- First\n\n- Last", cursor: 8,
    });
  });

  it("finds the line starting at the beginning of the textarea", () => {
    expect(continueBulletOnEnter("\n- First", 0, 0)).toBeNull();
    expect(continueBulletOnEnter("- First\n- Last", 0, 0)).toEqual({ value: "\n- - First\n- Last", cursor: 3 });
  });

  it.each(["", "Ordinary text", "  text", "-word", "-42", "*emphasis*", "•word"])("leaves non-bullet %j to the browser", (value) => {
    expect(continueBulletOnEnter(value, value.length, value.length)).toBeNull();
  });
});

describe("bulletTextIsEmpty", () => {
  it.each(["", " \n\t", "-", "- ", "  - \n• \n* \n", "-\n*\n•"])("recognizes marker-only or blank text %j", (value) => {
    expect(bulletTextIsEmpty(value)).toBe(true);
  });

  it.each(["- Answer", "\nPlain text\n- ", "-42", "- -", "*word*", "• Answer"])("recognizes actual content %j", (value) => {
    expect(bulletTextIsEmpty(value)).toBe(false);
  });
});

describe("stripTrailingEmptyBullet", () => {
  it.each(["-", "- ", "  *  ", "• "])("removes a sole empty bullet %j", (value) => {
    expect(stripTrailingEmptyBullet(value)).toBe("");
  });

  it("removes just the final empty bullet and its preceding newline", () => {
    expect(stripTrailingEmptyBullet("  - First  \n- \n  •   ")).toBe("  - First  \n- ");
    expect(stripTrailingEmptyBullet("- First\r\n- ")).toBe("- First");
  });

  it.each(["", "   ", "- First  ", "- \n- Last", "- First\n\n", "- First\n-42"])("preserves everything in %j", (value) => {
    expect(stripTrailingEmptyBullet(value)).toBe(value);
  });
});
