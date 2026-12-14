import { z } from 'zod';

export const routingSlots = ['utility', 'research', 'translation', 'fallback'] as const;
export type RoutingSlot = typeof routingSlots[number];
export const routingRequest = z.object({
  revision: z.number().int().nonnegative(),
  routes: z.object({
    utility: z.string().min(1).max(200).optional(),
    research: z.string().min(1).max(200).optional(),
    translation: z.string().min(1).max(200).optional(),
    fallback: z.string().min(1).max(200).nullable().optional(),
  }).strict(),
}).strict();

// Pick known fields at the BFF boundary; never relay credentials or endpoints.
export const routingResponse = z.object({
  revision: z.number().int().nonnegative(),
  routes: routingRequest.shape.routes,
  effective: z.object({ utility: z.string(), research: z.string(), translation: z.string(), fallback: z.string().nullable() }),
  editable: z.boolean(),
  updatedAt: z.string().nullable(),
  updatedBy: z.string().nullable(),
  providers: z.array(z.object({
    id: z.string(), lightConfigured: z.boolean(), heavyConfigured: z.boolean(),
    models: z.array(z.string()), credentialEnv: z.string(),
  })),
});
export type RoutingResponse = z.infer<typeof routingResponse>;
