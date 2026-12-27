-- One made-up page of each kind that `next build` prerenders, for web-build.yml.
-- The workflow lists the paths these rows become and fails if one isn't built.
INSERT INTO egghead_ContentResource (id, type, createdById, fields) VALUES
  ('build-course', 'post', 'build-author', JSON_OBJECT(
    'postType', 'course', 'slug', 'build-course', 'title', 'A course for the build',
    'state', 'published', 'visibility', 'public', 'description', 'Two lessons, one in a section.',
    'body', '## What you learn\n\nHow a *course* page is built.',
    'instructor', JSON_OBJECT('name', 'Made-up Author'))),
  ('build-section', 'section', 'build-author', JSON_OBJECT(
    'slug', 'build-section', 'title', 'A section', 'state', 'published', 'visibility', 'public')),
  ('build-section-lesson', 'post', 'build-author', JSON_OBJECT(
    'postType', 'lesson', 'slug', 'build-section-lesson', 'title', 'A lesson in a section',
    'state', 'published', 'visibility', 'public', 'duration', 61, 'isProContent', TRUE,
    'description', 'For members.', 'body', 'Text with `code` in it.')),
  ('build-free-lesson', 'post', 'build-author', JSON_OBJECT(
    'postType', 'lesson', 'slug', 'build-free-lesson', 'title', 'A free lesson in the course',
    'state', 'published', 'visibility', 'public', 'duration', 62, 'access', 'free',
    'description', 'For everyone.', 'body', 'Text with [a link](https://example.com).')),
  ('build-lesson', 'post', 'build-author', JSON_OBJECT(
    'postType', 'lesson', 'slug', 'build-lesson', 'title', 'A lesson without a course',
    'state', 'published', 'visibility', 'public', 'description', 'With a video.',
    'body', '```ts\nconst answer = 42;\n```')),
  ('build-video', 'videoResource', 'build-author', JSON_OBJECT(
    'state', 'ready', 'muxPlaybackId', 'made-up-playback-id', 'duration', 63,
    'transcript', '[00:00] Made-up words.')),
  ('build-article', 'post', 'build-author', JSON_OBJECT(
    'postType', 'article', 'slug', 'build-article', 'title', 'An article for the build',
    'state', 'published', 'visibility', 'public', 'description', 'Headings, a list and code.',
    'body', '## A heading\n\n- one\n- two\n\n```js\nconsole.log("built");\n```')),
  ('build-talk', 'post', 'build-author', JSON_OBJECT(
    'postType', 'talk', 'slug', 'build-talk', 'title', 'A talk for the build',
    'state', 'published', 'visibility', 'public', 'body', 'About the talk.')),
  ('build-case-study', 'post', 'build-author', JSON_OBJECT(
    'postType', 'case-study', 'slug', 'build-case-study', 'title', 'A case study for the build',
    'state', 'published', 'visibility', 'public', 'body', 'About the case.')),
  ('build-success-story', 'post', 'build-author', JSON_OBJECT(
    'postType', 'success-story', 'slug', 'build-success-story', 'title', 'A success story for the build',
    'state', 'published', 'visibility', 'public', 'body', 'About the success.')),
  ('build-campaign', 'post', 'build-author', JSON_OBJECT(
    'postType', 'campaign', 'slug', 'build-campaign', 'title', 'A campaign for the build',
    'state', 'published', 'visibility', 'public', 'body', 'About the campaign.')),
  ('build-podcast', 'post', 'build-author', JSON_OBJECT(
    'postType', 'podcast', 'contentResourceKind', 'podcast-show', 'slug', 'build-podcast',
    'title', 'A podcast for the build', 'state', 'published', 'visibility', 'public',
    'description', 'One episode.')),
  ('build-episode', 'post', 'build-author', JSON_OBJECT(
    'postType', 'podcast', 'contentResourceKind', 'podcast-episode', 'slug', 'build-episode',
    'podcastShowSlug', 'build-podcast', 'title', 'An episode for the build',
    'state', 'published', 'visibility', 'public', 'duration', 64,
    'mediaUrl', 'https://example.com/episode.mp3', 'body', 'Show notes.'));

INSERT INTO egghead_ContentResourceResource (resourceOfId, resourceId, position) VALUES
  ('build-course', 'build-section', 0),
  ('build-section', 'build-section-lesson', 0),
  ('build-course', 'build-free-lesson', 1),
  ('build-lesson', 'build-video', 0),
  ('build-podcast', 'build-episode', 0);
