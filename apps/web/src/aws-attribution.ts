/**
 * AWS icon attribution and non-affiliation text (docs/architecture/AWS_ICONS.md, sections 5 and
 * 6). Shown in the page footer and embedded in every SVG export that contains AWS icons.
 *
 * `AWS_ICON_ATTRIBUTION` is copied here, not imported, so that the main bundle does not pull in
 * the icon catalogue; a unit test keeps the copy equal to the one in `@archflow/aws-architecture`.
 * The PNG export carries no caption (the image is exactly what the canvas shows); the notice is
 * in the page footer and in the SVG metadata.
 */
export const AWS_ATTRIBUTION_TEXT =
  "Amazon Web Services, AWS, the Powered by AWS logo, and the AWS icons are trademarks of Amazon.com, Inc. or its affiliates.";

export const AWS_NON_AFFILIATION_TEXT =
  "ArchFlow AI is not affiliated with, endorsed by or sponsored by Amazon Web Services.";

/** Both sentences, for the footer and for exported files. */
export const AWS_NOTICE_TEXT = `${AWS_ATTRIBUTION_TEXT} ${AWS_NON_AFFILIATION_TEXT}`;
