import Image from "next/image";
import Link from "next/link";

import type { SearchResult } from "../../../content/search";
import { searchHref } from "./search-href";

const MAX_VISIBLE_TAGS = 3;

export function formatSearchDuration(seconds: number) {
  const hours = Math.floor(seconds / 3600);
  const minutes = Math.floor((seconds % 3600) / 60);
  const rest = seconds % 60;
  if (hours) return minutes ? `${hours}h ${minutes}m` : `${hours}h`;
  if (minutes) return rest ? `${minutes}m ${rest}s` : `${minutes}m`;
  return `${rest}s`;
}

export function instructorInitials(name: string) {
  const words = name.split(" ").filter(Boolean);
  const first = words[0]?.[0] ?? "";
  const last = words.length > 1 ? (words.at(-1)?.[0] ?? "") : "";
  return `${first}${last}`.toUpperCase();
}

export function SearchResultCard({ result }: { result: SearchResult }) {
  const { course, durationSeconds, free, instructor, tags } = result;
  const visibleTags = tags.slice(0, MAX_VISIBLE_TAGS);
  const hiddenTagCount = tags.length - visibleTags.length;

  return (
    <article className="egghead-search-card">
      <h2 className="egghead-search-title">
        <a href={result.href}>{result.title}</a>
      </h2>
      <p className="egghead-search-context">
        <span className="egghead-search-type">{result.type}</span>
        {course ? (
          <Link className="egghead-search-course" href={course.href} prefetch={false}>
            {course.title}
          </Link>
        ) : null}
        {durationSeconds ? (
          <span className="tabular-nums">
            <span className="sr-only">Duration </span>
            {formatSearchDuration(durationSeconds)}
          </span>
        ) : null}
        {free ? <span className="egghead-search-free">Free</span> : null}
      </p>
      {result.description ? (
        <p className="egghead-search-description">{result.description}</p>
      ) : null}
      {instructor || visibleTags.length ? (
        <div className="egghead-search-footer">
          {instructor ? (
            <Link
              className="egghead-search-instructor"
              href={searchHref({ instructor: instructor.name })}
              prefetch={false}
            >
              {instructor.avatarUrl ? (
                <Image
                  alt=""
                  className="egghead-search-avatar"
                  height={28}
                  src={instructor.avatarUrl}
                  width={28}
                />
              ) : (
                <span aria-hidden="true" className="egghead-search-avatar">
                  {instructorInitials(instructor.name)}
                </span>
              )}
              <span className="egghead-search-instructor-name">{instructor.name}</span>
            </Link>
          ) : null}
          {visibleTags.length ? (
            <ul aria-label="Topics" className="egghead-search-tags">
              {visibleTags.map((tag) => (
                <li key={tag}>
                  <Link href={searchHref({ term: tag })} prefetch={false}>
                    {tag}
                  </Link>
                </li>
              ))}
              {hiddenTagCount > 0 ? (
                <li className="egghead-search-tags-more">
                  <span className="sr-only">and </span>+{hiddenTagCount}
                  <span className="sr-only"> more</span>
                </li>
              ) : null}
            </ul>
          ) : null}
        </div>
      ) : null}
    </article>
  );
}
