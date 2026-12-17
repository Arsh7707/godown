import { describe, expect, it } from "vitest";
import { searchList } from "@/lib/search";

const parties = ["Sharma Textiles", "Gupta Traders", "Veer Sudarshan Brothers", "Sarfaraz (Thakurdwara)", "Karan & Co", "वर्मा स्टोर", "Ramesh Cloth House"];
const items = ["D-4012", "D-4013", "Crown", "Famous", "Novella", "Vistara · Red", "Vistara · Blue", "Cotton Poplin"];
const find = (list: string[], q: string) => searchList(list, q, (s) => [s]);

describe("searching a list", () => {
  it("an empty search shows everything, in the same order", () => {
    expect(find(parties, "")).toEqual(parties);
    expect(find(parties, "  ")).toEqual(parties);
  });

  it("finds a party typed in Hindi, English or Hinglish", () => {
    for (const q of ["Sharma", "sharma", "sarma", "Sharmaa", "शर्मा", "ਸ਼ਰਮਾ", "Sharma ji", "शर्मा टेक्सटाइल्स"]) expect(find(parties, q), q).toEqual(["Sharma Textiles"]);
    for (const q of ["गुप्ता", "gupta", "Guptaa"]) expect(find(parties, q), q).toEqual(["Gupta Traders"]);
    for (const q of ["verma", "varma", "वर्मा"]) expect(find(parties, q), q).toEqual(["वर्मा स्टोर"]);
    for (const q of ["vir sudershan", "वीर सुदर्शन"]) expect(find(parties, q), q).toEqual(["Veer Sudarshan Brothers"]);
  });

  it("finds it while the word is still being typed", () => {
    for (const q of ["शर", "शर्", "शर्म", "shar", "sha"]) expect(find(parties, q), q).toContain("Sharma Textiles");
    for (const q of ["गु", "गुप", "gup"]) expect(find(parties, q), q).toContain("Gupta Traders");
  });

  it("finds items, by sound, colour word or a small mistake", () => {
    expect(find(items, "फेमस")).toEqual(["Famous"]);
    expect(find(items, "क्राउन")).toEqual(["Crown"]);
    expect(find(items, "लाल विस्तारा")).toEqual(["Vistara · Red"]);
    expect(find(items, "Novela")).toEqual(["Novella"]);
    expect(find(items, "Vistra")).toEqual(["Vistara · Red", "Vistara · Blue"]);
  });

  it("design numbers: typed any way, but never a near number", () => {
    for (const q of ["4012", "d4012", "D-4012", "d 4012", "४०१२"]) expect(find(items, q), q).toEqual(["D-4012"]);
    expect(find(items, "401")).toEqual(["D-4012", "D-4013"]);
    expect(find(items, "4014")).toEqual([]);
  });

  it("finds nothing for something that isn't there", () => {
    for (const q of ["zzqqxx", "Bombay", "मुंबई", "9999"]) expect(find([...parties, ...items], q), q).toEqual([]);
  });

  it("words may be in different names of one row (party + item)", () => {
    const rows = [["Sharma Textiles", "Crown"], ["Sharma Textiles", "Famous"], ["Gupta Traders", "Crown"]];
    expect(searchList(rows, "शर्मा crown", (r) => r)).toEqual([rows[0]]);
  });

  it("stays quick on a long list", () => {
    const many = Array.from({ length: 3000 }, (_, i) => `Party ${i} Traders`);
    const start = performance.now();
    find(many, "शर्मा");
    find(many, "Shrama");
    expect(performance.now() - start).toBeLessThan(1500);
  });
});
