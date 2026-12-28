import { APIError, type CollectionConfig } from "payload";
import { runtimeStorage, createStore } from "../media/storage";
import { MediaError } from "../media/errors";
import { optimizeMedia, mediaFileFetchOptions } from "../media/hooks";
import {
  registerWriter,
  finishStandalone,
  isMediaWrite,
} from "../media/writers";
import { mediaImageSizes } from "@fxmk/shared";

import {
  FixedToolbarFeature,
  InlineToolbarFeature,
  lexicalEditor,
} from "@payloadcms/richtext-lexical";

import { generateAltTextEndpoint } from "./generate-alt-text-endpoint";

const storage = runtimeStorage();
export const Media: CollectionConfig = {
  slug: "media",
  endpoints: [generateAltTextEndpoint],
  hooks: {
    beforeOperation: [
      async ({ operation, req }) => {
        if (!isMediaWrite(operation)) return;
        if (process.env.MEDIA_WRITES_PAUSED === "true")
          throw new APIError("Media editing is temporarily paused", 503);
        try {
          await registerWriter(req);
        } catch (error) {
          if (error instanceof MediaError)
            throw new APIError(error.message, 503);
          throw error;
        }
      },
    ],
    afterOperation: [
      async ({ operation, req }) => {
        if (isMediaWrite(operation)) await finishStandalone(req);
      },
    ],
    afterError: [
      async ({ req }) => {
        await finishStandalone(req);
      },
    ],
    beforeChange: [
      optimizeMedia(
        storage.publicBaseUrl !== undefined ? createStore(storage) : undefined,
      ),
    ],
  },
  fields: [
    {
      name: "imageVariants",
      type: "json",
      admin: { hidden: true, readOnly: true },
      access: { create: () => false, update: () => false },
    },
    {
      type: "tabs",
      tabs: [
        {
          label: "Alternative Text",
          fields: [
            {
              name: "alt",
              label: "Alternative Text",
              type: "text",
              admin: {
                description:
                  "A brief description of the media for screen readers and search engines. It is not displayed on the page but is important for accessibility. For images an alt text can be generated automatically using OpenAI.",
                components: {
                  afterInput: [
                    "@/collections/generate-alt-text-button#GenerateAltTextButton",
                  ],
                },
              },
            },
          ],
        },
        {
          label: "Caption",
          fields: [
            {
              name: "caption",
              type: "richText",
              editor: lexicalEditor({
                features: ({ rootFeatures }) => {
                  return [
                    ...rootFeatures,
                    FixedToolbarFeature(),
                    InlineToolbarFeature(),
                  ];
                },
              }),
            },
          ],
        },
      ],
    },
  ],
  upload: {
    ...(storage.publicBaseUrl
      ? mediaFileFetchOptions(process.env.SERVER_URL)
      : {}),
    disableLocalStorage: true,
    mimeTypes: ["image/*", "video/*"],
    displayPreview: true,
    adminThumbnail: "thumbnail",
    focalPoint: true,
    imageSizes: mediaImageSizes,
  },
};
