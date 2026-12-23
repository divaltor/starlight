export interface SearchResult {
  photo_id: string;
  original_url: string;
  s3_path: string | null;
  username: string | null;
  tweet_id: string;
  tweet_created_at: Date;
  is_nsfw: boolean;
  height: number | null;
  width: number | null;
  final_score: number;
}

export interface PhotoData {
  id: string;
  url: string;
  is_nsfw?: boolean;
  height?: number;
  width?: number;
  alt: string;
}

export interface TweetData {
  id: string;
  artist: string;
  date: string;
  photos: PhotoData[];
  hasMultipleImages: boolean;
  sourceUrl?: string;
}

export interface TweetsPageResult {
  tweets: TweetData[];
  nextCursor: string | null;
}

export interface SearchPageResult {
  results: TweetData[];
  nextCursor: string | null;
}
