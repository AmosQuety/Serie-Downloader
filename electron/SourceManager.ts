import { SeriesMetadata, EpisodeMetadata } from '../src/types/sources';
import { ArchiveOrgSource, LOCSource, NASAStockSource } from './sources';

export interface VideoSource {
  readonly id: string;
  readonly name: string;
  search(query: string): Promise<SeriesMetadata[]>;
  getSeasonLinks(seriesId: string): Promise<{ number: number; url: string }[]>;
  getEpisodes(seriesId: string, seasonNumber: number): Promise<EpisodeMetadata[]>;
  getDownloadUrl(episodeId: string): Promise<string>;
}

/**
 * Only sources with an official API that returns direct media files.
 *
 * Seven earlier sources were removed: YouTube, Vimeo CC, NFB, Open Culture,
 * British Council, Pratt Archive and Public Domain Movie. They returned web
 * pages or embedded players rather than files (so "downloads" saved HTML as
 * .mp4), Vimeo CC was an empty stub, and getting the video out of YouTube or
 * Vimeo players would mean going around those sites' terms. They can be
 * restored from git history if a proper API route appears.
 */
function createDefaultSources(): VideoSource[] {
  return [new ArchiveOrgSource(), new LOCSource(), new NASAStockSource()];
}

export class SourceManager {
  private sources: Map<string, VideoSource> = new Map();

  /**
   * Accepts an explicit source list so tests can inject fakes instead of
   * hitting the real sources over the network.
   */
  constructor(sources: VideoSource[] = createDefaultSources()) {
    for (const source of sources) {
      this.registerSource(source);
    }
  }

  registerSource(source: VideoSource) {
    this.sources.set(source.id, source);
  }

  getSource(id: string): VideoSource | undefined {
    return this.sources.get(id);
  }

  getAllSources(): VideoSource[] {
    return Array.from(this.sources.values());
  }

  async searchAll(query: string): Promise<{ sourceId: string; results: SeriesMetadata[] }[]> {
    const searchPromises = this.getAllSources().map(async (source) => {
      const results = await source.search(query);
      return {
        sourceId: source.id,
        results,
      };
    });

    const outcomes = await Promise.allSettled(searchPromises);
    
    return outcomes.map((outcome, index) => {
      if (outcome.status === 'fulfilled') {
        return outcome.value;
      } else {
        const sourceId = this.getAllSources()[index].id;
        console.error(`Search failed for source ${sourceId}:`, outcome.reason);
        return {
          sourceId,
          results: [],
        };
      }
    });
  }
}

export const sourceManager = new SourceManager();
