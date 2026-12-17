import { z } from 'zod';

export const STORY_UI_CATALOG_ID = 'urn:uimori:story-ui:1';

export type StoryUiSchemaTag =
  | 'DynamicString'
  | 'DynamicNumber'
  | 'DynamicBoolean'
  | 'DynamicStringList'
  | 'DynamicValue'
  | 'DataBinding'
  | 'FunctionCall'
  | 'Child'
  | 'ChildList'
  | 'Action'
  | 'CheckRule'
  | 'IconName';

const schemaTags = new WeakMap<z.ZodType, StoryUiSchemaTag>();
function tag<T extends z.ZodType>(schema: T, name: StoryUiSchemaTag): T {
  schemaTags.set(schema, name);
  return schema;
}
export function storyUiSchemaTag(schema: z.ZodType): StoryUiSchemaTag | undefined {
  return schemaTags.get(schema);
}

const dataBinding = tag(z.strictObject({ '@path': z.string() }), 'DataBinding');
const functionCall = tag(
  z.strictObject({
    '@call': z.string(),
    args: z.record(z.string(), z.unknown()).optional(),
    catalogId: z.string().optional(),
  }),
  'FunctionCall'
);
const plainDynamicObject = z
  .record(z.string(), z.unknown())
  .refine((obj) => !('@path' in obj) && !('@call' in obj), {
    message: 'Plain object cannot contain @path or @call',
  });
const dynamicValue = tag(
  z.union([
    z.string(),
    z.number(),
    z.boolean(),
    z.null(),
    z.array(z.unknown()),
    dataBinding,
    functionCall,
    plainDynamicObject,
  ]),
  'DynamicValue'
);
const dynamicString = tag(z.union([z.string(), dataBinding, functionCall]), 'DynamicString');
const dynamicNumber = tag(z.union([z.number(), dataBinding, functionCall]), 'DynamicNumber');
const dynamicBoolean = tag(z.union([z.boolean(), dataBinding, functionCall]), 'DynamicBoolean');
const dynamicStringList = tag(
  z.union([z.array(z.string()), dataBinding, functionCall]),
  'DynamicStringList'
);
const child = tag(z.string(), 'Child');
const childList = tag(
  z.union([
    z.array(z.string()),
    z.strictObject({
      componentId: z.string(),
      path: z.string(),
    }),
  ]),
  'ChildList'
);
const checkRule = tag(
  z.strictObject({
    condition: z.union([dataBinding, functionCall]),
    message: z.string().optional(),
  }),
  'CheckRule'
);
const checks = z.array(checkRule).optional();
const action = tag(
  z.union([
    z.strictObject({
      event: z.strictObject({
        name: z.string(),
        userMessage: dynamicString.optional(),
        context: z.record(z.string(), dynamicValue).optional(),
      }),
    }),
    z.strictObject({
      functionCall,
    }),
  ]),
  'Action'
);

const weight = z.number().optional();
const label = z.string().max(500);

export const storyUiTones = ['neutral', 'accent', 'positive', 'caution', 'danger', 'info'] as const;
export const storyUiAccents = [
  'red',
  'orange',
  'amber',
  'green',
  'teal',
  'blue',
  'indigo',
  'violet',
  'pink',
  'gray',
] as const;
export const storyUiSurfaces = ['outline', 'tint', 'gradient', 'glass', 'glow'] as const;
export const storyUiFigureFrames = [
  'plain',
  'polaroid',
  'editorial',
  'manga',
  'cinema',
  'print',
  'paper',
] as const;
export const storyUiStageAspects = ['16:9', '4:3', 'wide'] as const;
export const storyUiStageFramings = ['bust', 'knee', 'full'] as const;
export const storyUiStageAtmospheres = [
  'clear',
  'day',
  'dusk',
  'night',
  'rain',
  'blackout',
  'festival',
  'comic',
] as const;
export const storyUiStripLayouts = ['contact-sheet', 'manga', 'polaroid', 'film', 'grid'] as const;
export const storyUiIconNames = [
  'accountCircle',
  'add',
  'arrowBack',
  'arrowForward',
  'attachFile',
  'calendarToday',
  'call',
  'camera',
  'check',
  'close',
  'delete',
  'download',
  'edit',
  'event',
  'error',
  'fastForward',
  'favorite',
  'favoriteOff',
  'folder',
  'help',
  'home',
  'info',
  'locationOn',
  'lock',
  'lockOpen',
  'mail',
  'menu',
  'moreVert',
  'moreHoriz',
  'notificationsOff',
  'notifications',
  'pause',
  'payment',
  'person',
  'phone',
  'photo',
  'play',
  'print',
  'refresh',
  'rewind',
  'search',
  'send',
  'settings',
  'share',
  'shoppingCart',
  'skipNext',
  'skipPrevious',
  'star',
  'starHalf',
  'starOff',
  'stop',
  'upload',
  'visibility',
  'visibilityOff',
  'volumeDown',
  'volumeMute',
  'volumeOff',
  'volumeUp',
  'warning',
] as const;

const tone = z.enum(storyUiTones).optional();
const surface = z.enum(storyUiSurfaces).optional();
const accent = z.enum(storyUiAccents).optional();
const figureFrame = z.enum(storyUiFigureFrames).optional();
const figureScale = z.enum(['sm', 'md', 'lg']).optional();
const size = z.enum(['small', 'medium', 'large']).optional();
const iconNameEnum = tag(z.enum(storyUiIconNames), 'IconName');
const nodeId = z.string().regex(/^[\p{L}\p{N}_-]{1,40}$/u);
const square = z.number().int().min(0).max(15);
const span = z.number().int().min(1).max(16).optional();
const chartItems = z
  .array(z.strictObject({ label, value: z.number().finite() }))
  .min(1)
  .max(50);
const chart = z.strictObject({
  title: label,
  items: chartItems,
  unit: z.string().max(100).optional(),
  weight,
});
const look = z
  .string()
  .regex(/^[a-z][a-z0-9-]{0,31}(?: [a-z][a-z0-9-]{0,31}){0,3}$/)
  .optional();

export type StoryUiComponentEntry = {
  name: string;
  schema: z.ZodObject<z.ZodRawShape>;
  purpose?: string;
  authoredOnly?: boolean;
};

export type StoryUiFunctionEntry = {
  name: string;
  argsSchema: z.ZodObject<z.ZodRawShape>;
  required?: readonly string[];
};

const basicComponents: StoryUiComponentEntry[] = [
  {
    name: 'Image',
    schema: z.strictObject({
      url: dynamicString,
      description: dynamicString.optional(),
      fit: z.enum(['contain', 'cover', 'fill', 'none', 'scaleDown']).optional(),
      variant: z
        .enum(['icon', 'avatar', 'smallFeature', 'mediumFeature', 'largeFeature', 'header'])
        .optional(),
      frame: figureFrame,
      caption: dynamicString.optional(),
      weight,
    }),
  },
  {
    name: 'Icon',
    schema: z.strictObject({
      name: z.union([iconNameEnum, z.strictObject({ svgPath: dynamicString }), dataBinding]),
      weight,
    }),
  },
  {
    name: 'Row',
    schema: z.strictObject({
      children: childList,
      justify: z
        .enum(['center', 'end', 'spaceAround', 'spaceBetween', 'spaceEvenly', 'start', 'stretch'])
        .optional(),
      align: z.enum(['start', 'center', 'end', 'stretch']).optional(),
      weight,
    }),
  },
  {
    name: 'Column',
    schema: z.strictObject({
      children: childList,
      justify: z
        .enum(['start', 'center', 'end', 'spaceBetween', 'spaceAround', 'spaceEvenly', 'stretch'])
        .optional(),
      align: z.enum(['center', 'end', 'start', 'stretch']).optional(),
      weight,
    }),
  },
  {
    name: 'List',
    schema: z.strictObject({
      children: childList,
      direction: z.enum(['vertical', 'horizontal']).optional(),
      align: z.enum(['start', 'center', 'end', 'stretch']).optional(),
      weight,
    }),
  },
  {
    name: 'Tabs',
    schema: z.strictObject({
      tabs: z
        .array(
          z.strictObject({
            title: dynamicString,
            child,
          })
        )
        .min(1),
      weight,
    }),
  },
  {
    name: 'Modal',
    schema: z.strictObject({
      trigger: child,
      content: child,
      weight,
    }),
  },
  {
    name: 'Divider',
    schema: z.strictObject({
      axis: z.enum(['horizontal', 'vertical']).optional(),
      weight,
    }),
  },
  {
    name: 'Button',
    schema: z.strictObject({
      checks,
      child,
      variant: z.enum(['default', 'primary', 'borderless']).optional(),
      action,
      weight,
    }),
  },
  {
    name: 'TextField',
    schema: z.strictObject({
      checks,
      label: dynamicString,
      value: dynamicString.optional(),
      placeholder: dynamicString.optional(),
      variant: z.enum(['longText', 'number', 'shortText', 'obscured']).optional(),
      weight,
    }),
  },
  {
    name: 'CheckBox',
    schema: z.strictObject({
      checks,
      label: dynamicString,
      value: dynamicBoolean,
      weight,
    }),
  },
  {
    name: 'ChoicePicker',
    schema: z.strictObject({
      checks,
      label: dynamicString.optional(),
      variant: z.enum(['multipleSelection', 'mutuallyExclusive']).optional(),
      options: z.array(
        z.strictObject({
          label: dynamicString,
          value: z.string(),
        })
      ),
      value: dynamicStringList,
      displayStyle: z.enum(['checkbox', 'chips']).optional(),
      filterable: z.boolean().optional(),
      weight,
    }),
  },
  {
    name: 'Slider',
    schema: z.strictObject({
      checks,
      label: dynamicString.optional(),
      min: z.number().optional(),
      max: z.number(),
      value: dynamicNumber,
      steps: z.number().int().min(1).optional(),
      weight,
    }),
  },
];

export const storyUiExtensions: StoryUiComponentEntry[] = [
  {
    name: 'Text',
    schema: z.strictObject({
      text: dynamicString,
      variant: z
        .enum(['body', 'caption', 'headline', 'title', 'label', 'quote', 'mono', 'display'])
        .optional(),
      tone,
      align: z.enum(['start', 'center', 'end']).optional(),
      weight,
    }),
  },
  {
    name: 'Frame',
    purpose:
      'The outer shell of an in-world medium. Put it at the root so the block reads as a specific app, page, document or window instead of a generic panel.',
    schema: z.strictObject({
      child,
      title: dynamicString.optional(),
      subtitle: dynamicString.optional(),
      kind: z.enum(['panel', 'app', 'page', 'paper', 'terminal', 'system', 'note']).optional(),
      accent,
      weight,
      surface,
      backdrop: dynamicString.optional(),
      ornament: z.enum(['corners', 'inset', 'ribbon', 'stripes']).optional(),
    }),
  },
  {
    name: 'Card',
    purpose: 'A raised panel around one child. Give it a surface or accent to set it apart.',
    schema: z.strictObject({
      child,
      weight,
      surface,
      accent,
    }),
  },
  {
    name: 'Hero',
    purpose:
      'A banner with large text over an image or an accent gradient: a title card, location reveal, chapter opening, poster, event splash or profile cover.',
    schema: z.strictObject({
      title: dynamicString,
      subtitle: dynamicString.optional(),
      image: dynamicString.optional(),
      label: dynamicString.optional(),
      child: child.optional(),
      size,
      align: z.enum(['start', 'center', 'end']).optional(),
      accent,
      weight,
    }),
  },
  {
    name: 'Dialogue',
    purpose:
      'A visual-novel line: a speech box with a name plate and an optional standing portrait. Use it for a game-like or staged exchange, not for ordinary prose dialogue.',
    schema: z.strictObject({
      text: dynamicString,
      speaker: dynamicString.optional(),
      portrait: dynamicString.optional(),
      status: dynamicString.optional(),
      side: z.enum(['left', 'right']).optional(),
      accent,
      weight,
    }),
  },
  {
    name: 'Ring',
    purpose:
      'A circular meter with the figure in its center. Put several in a Row for a compact dashboard.',
    schema: z.strictObject({
      label: dynamicString,
      value: dynamicNumber,
      min: z.number().finite(),
      max: z.number().finite(),
      unit: z.string().max(100).optional(),
      tone,
      size,
      weight,
    }),
  },
  {
    name: 'Carousel',
    purpose:
      'A horizontal strip the reader swipes through, one item snapping into place at a time: a gallery, a hand of cards, a shop shelf, a character roster.',
    schema: z.strictObject({
      children: childList,
      itemWidth: z.enum(['narrow', 'medium', 'wide']).optional(),
      weight,
    }),
  },
  {
    name: 'Stack',
    purpose:
      'Layers its children on top of each other. The first child is the base, such as an Image; the rest are laid over it at the aligned position, such as a Badge, a caption or a Card with surface="glass".',
    schema: z.strictObject({
      children: childList,
      align: z
        .enum([
          'center',
          'top',
          'bottom',
          'start',
          'end',
          'topStart',
          'topEnd',
          'bottomStart',
          'bottomEnd',
        ])
        .optional(),
      weight,
    }),
  },
  {
    name: 'Message',
    purpose: 'One chat bubble. Stack several in a Column for a conversation.',
    schema: z.strictObject({
      text: dynamicString,
      sender: dynamicString.optional(),
      time: dynamicString.optional(),
      side: z.enum(['left', 'right', 'center']).optional(),
      status: dynamicString.optional(),
      avatar: dynamicString.optional(),
      weight,
    }),
  },
  {
    name: 'Post',
    purpose:
      'An authored entry: a forum post, comment, social post, review, email or news article.',
    schema: z.strictObject({
      text: dynamicString,
      author: dynamicString.optional(),
      title: dynamicString.optional(),
      time: dynamicString.optional(),
      meta: dynamicString.optional(),
      tag: dynamicString.optional(),
      avatar: dynamicString.optional(),
      variant: z.enum(['post', 'article', 'comment']).optional(),
      children: childList.optional(),
      weight,
    }),
  },
  {
    name: 'Notice',
    purpose:
      'A highlighted callout: a system alert, quest update, warning, encounter, breaking-news banner or push notification.',
    schema: z.strictObject({
      text: dynamicString,
      title: dynamicString.optional(),
      tone,
      icon: iconNameEnum.optional(),
      weight,
    }),
  },
  {
    name: 'Badge',
    purpose: 'A small pill for a category, rank, state or tag.',
    schema: z.strictObject({ text: dynamicString, tone, weight }),
  },
  {
    name: 'Stat',
    purpose: 'A labelled figure. Put several in a Grid or Row for a status board.',
    schema: z.strictObject({
      label: dynamicString,
      value: z.union([dynamicString, dynamicNumber]),
      hint: dynamicString.optional(),
      tone,
      weight,
    }),
  },
  {
    name: 'KeyValue',
    purpose: 'A field list such as a profile, wiki infobox, item description or receipt.',
    schema: z.strictObject({
      items: z
        .array(z.strictObject({ label, value: z.string().max(2000) }))
        .min(1)
        .max(50),
      title: label.optional(),
      weight,
    }),
  },
  {
    name: 'Timeline',
    purpose:
      'Ordered entries on a line: a log, chronology, itinerary, call history or quest objectives with their state.',
    schema: z.strictObject({
      items: z
        .array(
          z.strictObject({
            title: label,
            text: z.string().max(2000).optional(),
            time: label.optional(),
            state: z.enum(['done', 'current', 'pending', 'failed']).optional(),
          })
        )
        .min(1)
        .max(50),
      title: label.optional(),
      weight,
    }),
  },
  {
    name: 'Grid',
    purpose: 'Equal-width tiles for stats, inventory slots, cards or a gallery.',
    schema: z.strictObject({
      children: childList,
      columns: z.number().int().min(2).max(4).optional(),
      weight,
    }),
  },
  {
    name: 'Details',
    purpose:
      'A collapsible section for optional depth: full article text, older messages, spoilers, fine print.',
    schema: z.strictObject({
      title: dynamicString,
      child,
      open: z.boolean().optional(),
      weight,
    }),
  },
  {
    name: 'Avatar',
    purpose: 'A round portrait or initial for a profile header.',
    schema: z.strictObject({
      label: dynamicString,
      url: dynamicString.optional(),
      size,
      weight,
    }),
  },
  {
    name: 'Gauge',
    purpose: 'A filled bar for a bounded amount such as health, progress, trust or fuel.',
    schema: z.strictObject({
      label: dynamicString,
      value: dynamicNumber,
      min: z.number().finite(),
      max: z.number().finite(),
      unit: z.string().max(100).optional(),
      tone,
      weight,
    }),
  },
  { name: 'BarChart', purpose: 'Horizontal bars comparing labelled amounts.', schema: chart },
  { name: 'LineChart', purpose: 'A trend across ordered points.', schema: chart },
  { name: 'PieChart', purpose: 'Shares of a whole as a ring with a legend.', schema: chart },
  {
    name: 'RadarChart',
    purpose: 'A polygon profile across three or more traits, such as ability scores.',
    schema: z.strictObject({
      title: label,
      items: chartItems.min(3).max(12),
      max: z.number().finite().positive().optional(),
      weight,
    }),
  },
  {
    name: 'DataTable',
    purpose: 'Rows and columns of short text.',
    schema: z.strictObject({
      title: label,
      columns: z.array(label).min(1).max(20),
      rows: z.array(z.array(z.string().max(2000)).max(20)).max(100),
      weight,
    }),
  },
  {
    name: 'Profile',
    purpose:
      'A character card: portrait, name, a line about them and a few facts. Use it for an introduction, a roster entry, an idol or student file, a wanted notice or a dating-app profile.',
    schema: z.strictObject({
      title: dynamicString,
      subtitle: dynamicString.optional(),
      image: dynamicString.optional(),
      text: dynamicString.optional(),
      items: z
        .array(z.strictObject({ label, value: z.string().max(2000) }))
        .max(12)
        .optional(),
      child: child.optional(),
      accent,
      weight,
    }),
  },
  {
    name: 'Schedule',
    purpose:
      'A timetable: one column per day or slot with the entries that fall in it. Use it for a weekly plan, a lesson or training calendar, a tour, a shift roster or a festival program.',
    schema: z.strictObject({
      days: z.array(label).min(1).max(7),
      items: z
        .array(
          z.strictObject({
            day: z.number().int().min(0).max(6),
            title: label,
            time: label.optional(),
            text: z.string().max(2000).optional(),
            tone,
          })
        )
        .max(60),
      title: label.optional(),
      current: z.number().int().min(0).max(6).optional(),
      weight,
    }),
  },
  {
    name: 'Compare',
    purpose:
      'Figures standing side by side at their relative size, each with its value. Use it to compare heights, sizes, power levels, prices or scores, where the difference itself is the point.',
    schema: z.strictObject({
      items: z
        .array(
          z.strictObject({
            label,
            value: z.number().finite().nonnegative(),
            text: label.optional(),
          })
        )
        .min(2)
        .max(8),
      title: label.optional(),
      unit: z.string().max(100).optional(),
      shape: z.enum(['figure', 'bar']).optional(),
      weight,
    }),
  },
  {
    name: 'Slot',
    purpose:
      'One square item tile for a Grid: an inventory or equipment slot, a skill, a collectible card, a reward.',
    schema: z.strictObject({
      label: dynamicString,
      image: dynamicString.optional(),
      icon: iconNameEnum.optional(),
      value: z.union([dynamicString, dynamicNumber]).optional(),
      rarity: z.enum(['common', 'uncommon', 'rare', 'epic', 'legendary']).optional(),
      state: z.enum(['empty', 'locked', 'equipped']).optional(),
      weight,
    }),
  },
  {
    name: 'Rank',
    purpose:
      'A large grade stamp with optional stars: a performance result, an exam grade, a threat level, a review score, a tier.',
    schema: z.strictObject({
      value: dynamicString,
      label: dynamicString.optional(),
      text: dynamicString.optional(),
      stars: z.number().min(0).max(10).optional(),
      max: z.number().int().min(1).max(10).optional(),
      tone,
      weight,
    }),
  },
  {
    name: 'Combatant',
    purpose:
      'One fighter in a battle readout: name, portrait, resource bars such as HP and MP, and status effects. Stack allies and enemies in Columns for a party screen, a duel or a boss encounter.',
    schema: z.strictObject({
      title: dynamicString,
      bars: z
        .array(
          z.strictObject({
            label,
            value: z.number().finite(),
            max: z.number().finite().positive(),
            tone,
          })
        )
        .min(1)
        .max(4),
      subtitle: dynamicString.optional(),
      image: dynamicString.optional(),
      effects: z.array(z.strictObject({ label, tone })).max(8).optional(),
      side: z.enum(['ally', 'enemy']).optional(),
      state: z.enum(['active', 'guard', 'down']).optional(),
      weight,
    }),
  },
  {
    name: 'Route',
    purpose:
      'Places joined along a line, read from left to right: a journey, a subway or patrol route, stage progression, a chain of locations with the current one marked.',
    schema: z.strictObject({
      items: z
        .array(
          z.strictObject({
            title: label,
            text: z.string().max(2000).optional(),
            time: label.optional(),
            state: z.enum(['done', 'current', 'pending', 'failed']).optional(),
          })
        )
        .min(2)
        .max(20),
      title: label.optional(),
      weight,
    }),
  },
  {
    name: 'Graph',
    purpose:
      'People or things joined by labelled lines: a relationship chart, an evidence board, a skill or tech tree, a family tree, an org chart. The host places the nodes.',
    schema: z.strictObject({
      nodes: z
        .array(
          z.strictObject({
            id: nodeId,
            label,
            text: label.optional(),
            image: z.string().max(2000).optional(),
            tone,
            state: z.enum(['current', 'locked', 'unknown']).optional(),
          })
        )
        .min(2)
        .max(16),
      edges: z
        .array(
          z.strictObject({
            from: nodeId,
            to: nodeId,
            label: label.optional(),
            tone,
            arrow: z.enum(['end', 'both', 'none']).optional(),
            line: z.enum(['solid', 'dashed']).optional(),
          })
        )
        .max(40),
      title: label.optional(),
      layout: z.enum(['ring', 'tree']).optional(),
      center: nodeId.optional(),
      weight,
    }),
  },
  {
    name: 'Map',
    purpose:
      'A top-down grid of squares with areas and markers: a tactical or battle map, a dungeon floor, a building or school floor plan, a game board, a seating chart.',
    schema: z.strictObject({
      columns: z.number().int().min(2).max(16),
      rows: z.number().int().min(1).max(16),
      areas: z
        .array(
          z.strictObject({
            x: square,
            y: square,
            w: span,
            h: span,
            label: label.optional(),
            tone,
            terrain: z.enum(['floor', 'wall', 'water', 'hidden']).optional(),
          })
        )
        .max(40)
        .optional(),
      markers: z
        .array(
          z.strictObject({
            x: square,
            y: square,
            label,
            mark: z.string().max(3).optional(),
            icon: iconNameEnum.optional(),
            text: label.optional(),
            tone,
            state: z.enum(['current', 'down']).optional(),
          })
        )
        .max(30)
        .optional(),
      title: label.optional(),
      coords: z.boolean().optional(),
      weight,
    }),
  },
  {
    name: 'Calendar',
    purpose:
      'A month grid with entries on their dates: an idol or tour calendar, school events, deadlines, a countdown to a D-day. Use Schedule for a single week.',
    schema: z.strictObject({
      title: label,
      items: z
        .array(
          z.strictObject({
            date: z.number().int().min(1).max(40),
            title: label,
            time: label.optional(),
            text: z.string().max(2000).optional(),
            tone,
          })
        )
        .max(60)
        .optional(),
      month: z
        .string()
        .regex(/^\d{4}-(?:0[1-9]|1[0-2])$/)
        .optional(),
      start: z.number().int().min(0).max(9).optional(),
      length: z.number().int().min(1).max(40).optional(),
      days: z.array(label).min(1).max(10).optional(),
      current: z.number().int().min(1).max(40).optional(),
      weight,
    }),
  },
  {
    name: 'Figure',
    purpose:
      'A framed illustration with optional caption, subtitle, and lightbox zoom: polaroid, editorial, manga, cinema, print, paper, or plain.',
    schema: z.strictObject({
      image: dynamicString,
      caption: dynamicString.optional(),
      subtitle: dynamicString.optional(),
      frame: figureFrame,
      scale: figureScale,
      description: dynamicString.optional(),
      weight,
    }),
  },
  {
    name: 'Stage',
    authoredOnly: true,
    purpose:
      'A visual-novel stage with a backdrop, up to three standing characters, active speaker spotlight, and atmosphere overlay.',
    schema: z.strictObject({
      backdrop: dynamicString.optional(),
      actors: z
        .array(
          z.strictObject({
            image: dynamicString,
            label: label.optional(),
            expression: label.optional(),
          })
        )
        .max(3)
        .optional(),
      focus: z.number().int().min(0).max(2).optional(),
      atmosphere: z.enum(storyUiStageAtmospheres).optional(),
      aspect: z.enum(storyUiStageAspects).optional(),
      framing: z.enum(storyUiStageFramings).optional(),
      caption: dynamicString.optional(),
      weight,
    }),
  },
  {
    name: 'Strip',
    authoredOnly: true,
    purpose:
      'A multi-image gallery strip arranged as a contact sheet, manga panels, polaroid spread, film strip, or grid.',
    schema: z.strictObject({
      items: z
        .array(
          z.strictObject({
            image: dynamicString,
            caption: label.optional(),
            label: label.optional(),
          })
        )
        .min(1)
        .max(8),
      layout: z.enum(storyUiStripLayouts).optional(),
      title: label.optional(),
      caption: dynamicString.optional(),
      weight,
    }),
  },
];

export const STORY_UI_LEGACY_ONLY_FUNCTIONS: ReadonlySet<string> = new Set(['regex']);

const catalogFunctions: StoryUiFunctionEntry[] = [
  { name: 'required', argsSchema: z.strictObject({ value: z.any() }) },
  {
    name: 'regex',
    argsSchema: z.strictObject({ value: dynamicString, pattern: z.string() }),
  },
  {
    name: 'length',
    argsSchema: z.strictObject({
      value: dynamicString,
      min: z.number().int().min(0).optional(),
      max: z.number().int().min(0).optional(),
    }),
  },
  {
    name: 'numeric',
    argsSchema: z.strictObject({
      value: dynamicNumber,
      min: z.number().optional(),
      max: z.number().optional(),
    }),
  },
  { name: 'formatString', argsSchema: z.strictObject({ value: dynamicString }) },
  {
    name: 'formatNumber',
    argsSchema: z.strictObject({
      value: dynamicNumber,
      decimals: dynamicNumber.optional(),
      grouping: dynamicBoolean.optional(),
    }),
  },
  {
    name: 'and',
    argsSchema: z.strictObject({ values: z.array(dynamicBoolean).min(2) }),
  },
  {
    name: 'or',
    argsSchema: z.strictObject({ values: z.array(dynamicBoolean).min(2) }),
  },
  { name: 'not', argsSchema: z.strictObject({ value: dynamicBoolean }) },
];

export const storyUiTextKeys = [
  'tag',
  'title',
  'subtitle',
  'caption',
  'sender',
  'speaker',
  'author',
  'time',
  'text',
  'label',
  'unit',
  'meta',
  'status',
  'hint',
  'placeholder',
  'description',
];
export const storyUiNestedTextKeys: Record<string, string[]> = {
  tabs: ['title'],
  options: ['label'],
  items: ['label', 'value', 'title', 'text', 'time', 'caption'],
  bars: ['label', 'value', 'max'],
  effects: ['label'],
  nodes: ['label', 'text'],
  edges: ['label'],
  areas: ['label'],
  markers: ['label', 'text'],
  actors: ['label'],
};
export const storyUiNestedImageKeys: Record<string, string> = {
  nodes: 'image',
  actors: 'image',
  items: 'image',
};
export const storyUiDisplayValues = new Set(['Gauge', 'Rank', 'Ring', 'Slot', 'Stat']);
export const storyUiImageKeys: Record<string, string> = {
  Image: 'url',
  Avatar: 'url',
  Message: 'avatar',
  Post: 'avatar',
  Frame: 'backdrop',
  Hero: 'image',
  Dialogue: 'portrait',
  Profile: 'image',
  Slot: 'image',
  Combatant: 'image',
  Figure: 'image',
  Stage: 'backdrop',
};
export const storyUiTextLists = ['columns', 'days'];

const withLook = (entry: StoryUiComponentEntry): StoryUiComponentEntry => ({
  ...entry,
  schema: entry.schema.extend({ look }).strict(),
});

export const storyUiCatalog = {
  id: STORY_UI_CATALOG_ID,
  protocolVersion: '1.0' as const,
  components: new Map<string, StoryUiComponentEntry>(
    [...basicComponents, ...storyUiExtensions].map((entry) => [entry.name, withLook(entry)])
  ),
  functions: new Map<string, StoryUiFunctionEntry>(
    catalogFunctions.map((entry) => [entry.name, entry])
  ),
};

type ZodDefLike = {
  type: string;
  innerType?: z.ZodType;
  options?: z.ZodType[];
  entries?: Record<string, string>;
  element?: z.ZodType;
  checks?: { _zod?: { def?: Record<string, unknown> } }[];
};

function defOf(schema: z.ZodType): ZodDefLike {
  return schema.def as unknown as ZodDefLike;
}

export function objectShape(schema: z.ZodType): Record<string, z.ZodType> {
  return (schema as z.ZodObject<z.ZodRawShape>).shape as unknown as Record<string, z.ZodType>;
}

export function unwrapSchema(schema: z.ZodType): { inner: z.ZodType; optional: boolean } {
  let current = schema;
  let optional = false;
  while (true) {
    const def = defOf(current);
    if ((def.type === 'optional' || def.type === 'default') && def.innerType) {
      optional = true;
      current = def.innerType;
    } else {
      break;
    }
  }
  return { inner: current, optional };
}

export function arrayElementSchema(schema: z.ZodType): z.ZodType | undefined {
  const def = defOf(unwrapSchema(schema).inner);
  return def.type === 'array' ? def.element : undefined;
}

export function unionOptionSchemas(schema: z.ZodType): z.ZodType[] | undefined {
  const def = defOf(unwrapSchema(schema).inner);
  return def.type === 'union' ? def.options : undefined;
}

export function isDynamicSchema(schema: z.ZodType): boolean {
  const { inner } = unwrapSchema(schema);
  const tagName = storyUiSchemaTag(inner);
  if (
    tagName === 'DataBinding' ||
    tagName === 'FunctionCall' ||
    tagName === 'DynamicString' ||
    tagName === 'DynamicNumber' ||
    tagName === 'DynamicBoolean' ||
    tagName === 'DynamicStringList' ||
    tagName === 'DynamicValue'
  ) {
    return true;
  }
  const options = unionOptionSchemas(inner);
  return options ? options.some(isDynamicSchema) : false;
}

export function schemaEnumValues(schema: z.ZodType): string[] | undefined {
  const { inner } = unwrapSchema(schema);
  const def = defOf(inner);
  if (def.type === 'enum' && def.entries) return Object.values(def.entries);
  if (def.type === 'union' && def.options) {
    for (const option of def.options) {
      const found = schemaEnumValues(option);
      if (found) return found;
    }
  }
  return undefined;
}

export function schemaAcceptsNumber(schema: z.ZodType): boolean {
  const { inner } = unwrapSchema(schema);
  const tagName = storyUiSchemaTag(inner);
  if (tagName === 'DynamicNumber' || tagName === 'DynamicValue') return true;
  const def = defOf(inner);
  if (def.type === 'number') return true;
  if (def.type === 'union' && def.options) return def.options.some(schemaAcceptsNumber);
  return false;
}

export function schemaSlotKind(
  schema: z.ZodType
): 'Child' | 'ChildList' | 'Action' | 'CheckRuleList' | undefined {
  const { inner } = unwrapSchema(schema);
  const tagName = storyUiSchemaTag(inner);
  if (tagName === 'Child') return 'Child';
  if (tagName === 'ChildList') return 'ChildList';
  if (tagName === 'Action') return 'Action';
  const elem = arrayElementSchema(inner);
  if (elem && storyUiSchemaTag(unwrapSchema(elem).inner) === 'CheckRule') return 'CheckRuleList';
  return undefined;
}

export function schemaExpectsOptionObjects(schema: z.ZodType): boolean {
  const elemSchema = arrayElementSchema(schema);
  if (!elemSchema) return false;
  const elem = unwrapSchema(elemSchema).inner;
  if (defOf(elem).type !== 'object') return false;
  const shape = objectShape(elem);
  return 'label' in shape && 'value' in shape;
}

export function schemaIsNumberCheckType(schema: z.ZodType): boolean {
  const type = defOf(unwrapSchema(schema).inner).type;
  return type === 'number' || type === 'boolean';
}
