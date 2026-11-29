// From raccoon-vtt d2768be0258d shared/words.ts, less the 394 words that
// shared/words-cut.txt lists and scripts/wordCut.ts cuts
// (docs/design/m1-accounts.md, Appendix A, and D-261129-18).

/**
 * Words for the suggested account password (docs/design/m1-accounts.md,
 * section 7).
 *
 * The suggestion is five different words joined by hyphens, such as
 * `otter-lantern-maple-harbor-kettle`, so a person can remember it and
 * type it on a phone. That shapes the list:
 *
 * - Short (3 to 8 letters), lowercase a to z only, and spelled the way they
 *   sound. Words with a common second spelling (griffon, donut) and
 *   homophone pairs (night and knight) were left out, so a password read
 *   aloud is typed right the first time.
 * - Family friendly: nothing crude, no slang with a second meaning, no gore.
 * - 1,201 words, so five different ones give about 51 bits, which the
 *   sign-in limits put far out of reach of guessing (Appendix A's worked
 *   example).
 *
 * No name from the System Reference Document remains. Every word that
 * appears anywhere in RaccoonVTT's SRD files was cut, and so was every word
 * missing from Webster's Second International, so each word here is a common
 * English word and the list needs no CC BY notice.
 */
export const WORDS: readonly string[] = Object.freeze(
  `
  abacus abbey abbot acorn acrobat adder admiral agate alcove alder alley almanac almond alpaca
  amber amethyst anchor angle ant anteater antelope anthem antler anvil apple apricot apron
  aqueduct arbor arcade arch archer archway arena aria armada armchair artist aspen aster asteroid
  atlas attic aurora author autumn avenue axle azure bagel bagpipe baker bakery balcony ballad
  balloon bamboo banana bangle banjo banquet barge barley baron barrel basil basin basket bass
  bastion bauble bay bazaar beach beacon bean beanie bed bedpost bedroll bedroom bee beehive beet
  belfry bellhop bellows belt bench beryl bicycle bindle birch biscuit bishop bison blanket blaze
  blimp blizzard bloom blossom bluebell bluebird bluff boat bobbin bobcat bog bolero bonfire bonnet
  boots bouquet bowl bracelet bramble branch brazier bread breeze brewer brick bridge bridle
  brigand brine bristle brook broom brush buck bucket buckle buckler bud buffalo buggy bugle
  bulwark bundle bungalow burlap bus butler butter button buttress buzz cabbage cabin cabinet cable
  caboose cactus caddy cadence cairn cake calf calico camellia camera campfire canal candy canoe
  canopy canteen canticle canvas canyon caramel caravan cardinal caribou carol carp carpet carriage
  carrot cart carton carving cascade cashew catapult causeway cave cavern cedar celery cellar cello
  chair chalet chalice chamber chant chapel chariot charter checker cheer cheese cheetah chef
  cherry chestnut chick chime chimney chipmunk chisel chorus cider cinder cinnamon circlet cistern
  citadel citrus clam clasp cliff cloak clock cloister closet clove clue coach coat cobalt cobble
  cobbler cobweb cocoa coconut cocoon cod codex coffer colt comb comet compass concert conch cook
  cooper coral cork corn cornet corral cosmos cottage county cove cow cowbell coyote cradle crag
  crane crank crate crater crayon cream creek crest cricket crimson crochet crocus cross crossing
  crowbar crown crumpet crypt cub cuckoo cup cupboard cupcake curio curtain curve cushion cutlass
  cyclone cyclops cymbal cypress daffodil dahlia dainty daisy dam damsel dancer darling date dawn
  delta den dewdrop diadem dial diamond digger dill dimple dinghy dingo dock doe domino doorway
  dormouse dot doublet dove dowel dragnet drake drawer drill drizzle droplet drum duchy duck
  duckling duet duke dumpling dune dusk earl easel east echo eclair eclipse eel elbow elder elixir
  elm ember emerald empire emu enclave encore engine enlarge envelope epic equinox eraser estuary
  etude fable falcon fancy fanfare farm fathom fawn fen fence fennel fern ferret ferry ferryman
  fiddle fiesta fig fighter figment filly finch fir firefly fishbone fisher flagon flail flamingo
  flapjack flash fleece flicker flint flotilla flower flurry flute foal foam fodder folio footpath
  forest forge fort fortune fossil fountain foxglove foxhole fresco friar frigate fritter frolic
  fudge fugue furnace gadget galaxy galleon gallery galley gallop garden garlic garnet gate gauge
  gauntlet gazebo gazelle gem geode geyser gherkin giggle ginger giraffe glacier glade gleam glee
  glider glimmer gloom glow goblet goliath gondola gong goose gopher gorge gosling gourd gown
  granary granite grape gravel griddle grotto grouse grove guava guidance guitar gull gumdrop guppy
  haddock halberd hallway hamlet hammock hamster harbor hare harness harp harvest hatchet haven
  hawthorn haystack hazel headband healer hearth heath heather hedge hedgehog hemlock hen herald
  herb hermit heroine heroism heron hexagon hickory highland hilltop hinge hippo hitch hive hollow
  holly honey honeybee hook hoop horizon hornet hostel hull hum hurdle husk hyacinth ibex iceberg
  icicle igloo iguana impala indigo inkwell inlet inn iris island isle ivory ivy jackdaw jacket
  jade jaguar jam jasmine jasper jay jester jetty jig jingle jonquil journal journey joy jubilee
  jug juggler jungle juniper kale kangaroo kayak keel kernel kestrel kettle keystone kiln kilt king
  kingdom kipper kitchen kite kitten kiwi knapsack knoll knot koala lace ladder ladle ladybug
  lagoon lake lamb lance lancer landmark lane lantern lanyard larder lark lasso latch lattice
  laurel lavender lawn ledge ledger leek lemon lemonade lemur lentil leopard letter lettuce levee
  levitate library lichen lilac lilt lily lime limerick linden linen lintel llama lobster locket
  locust lodestar lodge loft log lollipop longboat lookout loom lotus luck lullaby lumber lute lyre
  madrigal magician magnolia magpie mailbox mallet manatee mandolin mango manor mansion mantis
  mantle maple marble march mare marigold marina mariner market marmot marsh marten mascot mason
  mast maul maze meadow medal meerkat melon mentor merchant meringue merlin mesa midnight milk mill
  millpond miner minnow minstrel mint minuet mirage mirth mitten moat mocha mole mongoose monk
  monolith monsoon moor moorland moose mortar mosquito moss moth motor motto mountain mud muffin
  mug mulberry murmur museum mustang mustard mystery mystic myth narwhal nautilus nebula nectar
  nest nettle nomad noodle nook noon north nova nugget nutmeg oar oarsman oasis oat oath oatmeal
  obelisk oboe ocarina ocelot octagon octave odyssey okapi olive onion onyx opal oracle orange
  orbit orca orchard orchid oriole osprey ostrich otter outlaw outpost oval oven overture owlet
  oxcart oyster paddle paddock pagoda painter palace palisade palm pan pancake panda pansy pantry
  papaya paper parasol parlor parrot parsley parsnip pasture pathway pavilion pawn pea peach
  peacock peak peanut pear pearl pebble pecan pelican pen pencil pendant penguin pennant pentagon
  peony pepper perch petal petunia pewter pheasant piano piccolo pickle picnic pie pier pigeon
  piglet pilgrim pillow pine pinnacle pinto piston pitcher pixie pizza plaid planet plateau
  platypus plaza plover plum plume poet polka pollen poncho pond pool poplar poppet poppy porch
  porridge portal pot potato potion potter pottery prairie pretzel primrose prince princess prism
  prune puddle puffin pulley puma pumpkin puppet puppy purse puzzle pyramid python quail quartz
  quest quill quilt quince quiver raccoon radish raft rafter rainbow raisin rampart ranch rattan
  rattle ravine recipe recorder redwood reed refrain reindeer relic rhino rhubarb ribbon rice
  riddle ridge ripple river rivulet road roadway robe robin rocket rod rogue rondo rose rosebud
  rowboat ruby rucksack rudder ruler runway rush sack saddle saffron saga sage sail sailor salmon
  salt sandal sapling sapphire sardine satchel sauna saw scallop scarf scarlet scepter schooner
  scooter scribe scroll sculptor seal season secret seed seer seesaw sentry sequoia serenade sesame
  sextant shamrock shanty sheep shelf shepherd shilling shimmer ship shipyard shoe shore shovel
  shower shrine shutter sigil signet signpost silo singer skate ski skiff skunk sky skylark slate
  sled sleigh slide slipper sloop slope sloth smith snail snowball snowdrop sock soil solstice
  sonata sonnet soup south spark sparkle sparrow spinach spindle spinner spool spring sprocket
  sprout spruce spyglass squash squire squirrel stadium stairway stallion stamp starfish starling
  steed steel steeple stem steppe stingray stirrup stockade stool stork stream street strudel
  student study stump sugar summer summit sundae sundial sunrise swamp swan swing switch sycamore
  syrup tadpole tailor talisman tambour tankard tapestry tapir tavern taxi tea teacher teacup
  teapot tempest tent terrace thicket thimble thistle thread throne thrush thyme ticket tide tin
  tinker toast toboggan toffee tollgate tomato tomb tome tongs top topaz torch tortoise toucan
  tower town towpath tractor trader trail train tram treetop trellis triangle tricycle trolley
  trombone trophy trout truck truffle trumpet trunk tuba tulip tuna tundra tune tunic turkey turnip
  turret twig twilight twine twinkle umbrella upland urchin valley valve van vanilla vapor velvet
  veranda verse vessel villa village villain vineyard violin viper volcano vow voyage waffle wagon
  wallaby wallet walnut walrus waltz ward warden wardrobe warren weaver west wharf wheat wheel whim
  whirl wick wicket wildcat willow windmill window wishbone wisteria wombat workshop wren yak yam
  yardarm yarn yarrow yearling yew yodel yurt zebra zephyr zeppelin zinnia zircon
`
    .trim()
    .split(/\s+/),
);
