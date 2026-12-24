import { describe, it, expect, vi, beforeEach } from "vitest";

vi.mock("axios", () => ({
  default: { get: vi.fn() },
}));

import axios from "axios";
import { ArchiveOrgSource, parseEpisodeNumbers } from "./ArchiveOrgSource";

const mockedGet = vi.mocked(axios.get);

describe("ArchiveOrgSource", () => {
  beforeEach(() => {
    mockedGet.mockReset();
  });

  describe("search", () => {
    it("maps advancedsearch docs to results with an archive thumbnail", async () => {
      mockedGet.mockResolvedValue({
        data: {
          response: {
            docs: [
              { identifier: "prelinger-1234", title: "A Public Domain Film", description: "<p>An <b>old</b> film</p>" },
            ],
          },
        },
      });

      const results = await new ArchiveOrgSource().search("prelinger");

      expect(results).toEqual([
        {
          id: "prelinger-1234",
          title: "A Public Domain Film",
          description: "An old film",
          thumbnail: "https://archive.org/services/img/prelinger-1234",
          seasons: [],
          sourceId: "archive-org",
        },
      ]);
    });

    it("queries the movies mediatype through the JSON API", async () => {
      mockedGet.mockResolvedValue({ data: { response: { docs: [] } } });

      await new ArchiveOrgSource().search("popeye");

      const [url, config] = mockedGet.mock.calls[0] as [string, { params: Record<string, unknown> }];
      expect(url).toBe("https://archive.org/advancedsearch.php");
      expect(config.params.q).toBe("(popeye) AND mediatype:(movies)");
      expect(config.params.output).toBe("json");
    });

    it("browses curated public-domain collections when the query is empty", async () => {
      mockedGet.mockResolvedValue({ data: { response: { docs: [] } } });

      await new ArchiveOrgSource().search("*");

      const [, config] = mockedGet.mock.calls[0] as [string, { params: Record<string, unknown> }];
      expect(String(config.params.q)).toContain("collection:(prelinger");
      expect(config.params["sort[]"]).toBe("downloads desc");
    });

    it("uses the first value when title or description come back as arrays", async () => {
      mockedGet.mockResolvedValue({
        data: { response: { docs: [{ identifier: "abc", title: ["First", "Second"], description: ["Desc"] }] } },
      });

      const [result] = await new ArchiveOrgSource().search("query");

      expect(result.title).toBe("First");
      expect(result.description).toBe("Desc");
    });

    it("skips docs missing an identifier or a title", async () => {
      mockedGet.mockResolvedValue({
        data: { response: { docs: [{ title: "No identifier here" }, { identifier: "has-id-only" }] } },
      });

      expect(await new ArchiveOrgSource().search("query")).toEqual([]);
    });

    it("returns an empty array instead of throwing when the request fails", async () => {
      mockedGet.mockRejectedValue(new Error("network down"));

      expect(await new ArchiveOrgSource().search("query")).toEqual([]);
    });
  });

  describe("getEpisodes", () => {
    it("reads the metadata API and keeps original video files in natural order", async () => {
      mockedGet.mockResolvedValue({
        data: {
          files: [
            { name: "Show S01E10.mp4", format: "MPEG4", size: "2048", source: "original" },
            { name: "Show S01E02.mp4", format: "MPEG4", size: "1024", source: "original" },
            { name: "Show S01E02_512kb.mp4", format: "512Kb MPEG4", source: "derivative" },
            { name: "readme.txt", format: "Text", source: "original" },
          ],
        },
      });

      const episodes = await new ArchiveOrgSource().getEpisodes("my show", 1);

      expect(mockedGet.mock.calls[0][0]).toBe("https://archive.org/metadata/my%20show");
      expect(episodes).toEqual([
        {
          id: "my show/Show S01E02.mp4",
          title: "Show S01E02",
          season: 1,
          number: 2,
          downloadUrl: "https://archive.org/download/my%20show/Show%20S01E02.mp4",
          fileSize: 1024,
          sourceId: "archive-org",
        },
        {
          id: "my show/Show S01E10.mp4",
          title: "Show S01E10",
          season: 1,
          number: 10,
          downloadUrl: "https://archive.org/download/my%20show/Show%20S01E10.mp4",
          fileSize: 2048,
          sourceId: "archive-org",
        },
      ]);
    });

    it("falls back to derivative copies when the item has no original video", async () => {
      mockedGet.mockResolvedValue({
        data: {
          files: [
            { name: "film.avi", format: "Cinepack", source: "derivative" },
            { name: "film.ogv", format: "Ogg Video", source: "derivative" },
          ],
        },
      });

      const episodes = await new ArchiveOrgSource().getEpisodes("film", 3);

      expect(episodes.map((e) => [e.title, e.season, e.number])).toEqual([
        ["film", 3, 1],
        ["film", 3, 2],
      ]);
    });

    it("returns an empty array when there are no files", async () => {
      mockedGet.mockResolvedValue({ data: {} });

      expect(await new ArchiveOrgSource().getEpisodes("empty-item", 1)).toEqual([]);
    });

    it("returns an empty array instead of throwing when the request fails", async () => {
      mockedGet.mockRejectedValue(new Error("network down"));

      expect(await new ArchiveOrgSource().getEpisodes("prelinger-1234", 1)).toEqual([]);
    });
  });

  describe("getDownloadUrl", () => {
    it("builds an encoded direct download URL from the episode id", async () => {
      const url = await new ArchiveOrgSource().getDownloadUrl("prelinger-1234/folder/my movie.mp4");

      expect(url).toBe("https://archive.org/download/prelinger-1234/folder/my%20movie.mp4");
    });
  });

  describe("parseEpisodeNumbers", () => {
    it.each([
      ["Show.S02E05.mkv", { season: 2, episode: 5 }],
      ["show_s1_e12.mp4", { season: 1, episode: 12 }],
      ["Show 3x07.mp4", { season: 3, episode: 7 }],
      ["Lone Ranger Episode 14.mp4", { episode: 14 }],
      ["Feature Film 1950.mp4", {}],
    ])("%s", (name, expected) => {
      expect(parseEpisodeNumbers(name)).toEqual(expected);
    });
  });
});
