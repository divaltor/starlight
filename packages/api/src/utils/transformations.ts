import { photoUrl } from "@starlight/utils";
import type { Photo, Tweet } from "@starlight/utils";
import { format } from "date-fns";
import type { SearchResult, TweetData } from "../types/tweets";

function transformTweetsBase<T extends Pick<Tweet, "id" | "createdAt" | "username">>(
  tweets: T[],
  getPhotos: (tweet: T) => (Pick<Photo, "id" | "originalUrl"> & {
    s3Url?: string;
    is_nsfw?: boolean;
    height?: number | null;
    width?: number | null;
  })[],
): TweetData[] {
  return tweets.map((tweet) => {
    const photos = getPhotos(tweet).map((photo) => {
      const extension = photo.originalUrl.split(".").pop() ?? "jpg";

      return {
        id: photo.id,
        url: photo.s3Url !== undefined && photo.s3Url !== "" ? photo.s3Url : photo.originalUrl,
        is_nsfw: photo.is_nsfw,
        height: photo.height ?? undefined,
        width: photo.width ?? undefined,
        alt: `${tweet.username}-${photo.id}.${extension}`,
      };
    });

    return {
      id: tweet.id,
      artist: tweet.username !== null && tweet.username !== "" ? `@${tweet.username}` : "@good_artist",
      date: format(tweet.createdAt, "MMM d, yyyy"),
      photos,
      hasMultipleImages: photos.length > 1,
      sourceUrl: `https://x.com/i/status/${tweet.id}`,
    };
  });
}

export const transformTweets = (
  tweets: (Pick<Tweet, "id" | "createdAt" | "username"> & {
    photos: Pick<Photo, "id" | "originalUrl" | "s3Path" | "height" | "width">[];
  })[],
) => transformTweetsBase(tweets, (tweet) => tweet.photos.map((photo) => ({ ...photo, s3Url: photoUrl(photo) })));

export const transformSearchResults = (results: SearchResult[], baseCdnUrl: string): TweetData[] => {
  const grouped: Record<
    string,
    {
      id: string;
      username: string | null;
      createdAt: Date;
      photos: {
        id: string;
        originalUrl: string;
        s3Url?: string;
        is_nsfw?: boolean;
        height: number | null;
        width: number | null;
      }[];
    }
  > = {};

  for (const result of results) {
    let tweet = grouped[result.tweet_id];

    if (!tweet) {
      tweet = {
        id: result.tweet_id,
        username: result.username,
        createdAt: result.tweet_created_at,
        photos: [],
      };
      grouped[result.tweet_id] = tweet;
    }

    tweet.photos.push({
      id: result.photo_id,
      originalUrl: result.original_url,
      s3Url: result.s3_path !== null && result.s3_path !== "" ? `${baseCdnUrl}/${result.s3_path}` : undefined,
      is_nsfw: result.is_nsfw,
      height: result.height,
      width: result.width,
    });
  }

  return transformTweetsBase(Object.values(grouped), (tweet) => tweet.photos);
};
