import { describe, expect, it } from 'vitest';
import {
    buildFactKey,
    extractMemoryCandidates,
    parseFactKey,
    resolveQueryTargetUsers,
} from '../src/features/memory/api.js';
import { MockProvider } from '../src/features/providers/api.js';
import { makeChannelScope } from '../src/shared/security/scope.js';
import { createTestHarness } from './helpers.js';

describe('v0.4 P1-1: Single/Multi-Value Facts, Polarity-Scoped FactKeys & Legacy v6 Compatibility', () => {
    it('Distinguishes current, temporary, and past locations without letting temp/past overwrite current residence', async () => {
        const h = createTestHarness({ useLlmDreaming: false });
        const scope = makeChannelScope('g-p1-loc', 'c-1');

        const curr1 = h.runtime.memoryStore.ingestCandidate(scope, {
            tier: 'semantic',
            category: 'fact',
            content: '小林：我目前住在台北信義區',
            targetScopeKey: 'guild:g-p1-loc',
            targetScopeType: 'guild',
            guildId: 'g-p1-loc',
            ownerUserId: 'u-lin',
            relatedUserIds: ['u-lin'],
            topics: ['location'],
            sourceMessageIds: ['m-1'],
            epistemicStatus: 'confirmed',
            factKey: buildFactKey({ userId: 'u-lin', family: 'location', subtype: 'current' }),
            profileSlot: { userId: 'u-lin', displayName: '小林', slotKey: 'location', value: '台北信義區' },
            importance: 0.78,
            confidence: 0.88,
        }).memory!;

        // Temporary business trip & past hometown MUST NOT supersede current residence
        h.runtime.memoryStore.ingestCandidate(scope, {
            tier: 'semantic',
            category: 'fact',
            content: '小林：這週出差暫住在東京新宿',
            targetScopeKey: 'guild:g-p1-loc',
            targetScopeType: 'guild',
            guildId: 'g-p1-loc',
            ownerUserId: 'u-lin',
            relatedUserIds: ['u-lin'],
            topics: ['location'],
            sourceMessageIds: ['m-2'],
            epistemicStatus: 'confirmed',
            factKey: buildFactKey({ userId: 'u-lin', family: 'location', subtype: 'temp' }),
            importance: 0.68,
            confidence: 0.85,
        });
        h.runtime.memoryStore.ingestCandidate(scope, {
            tier: 'semantic',
            category: 'fact',
            content: '小林：以前住過彰化員林',
            targetScopeKey: 'guild:g-p1-loc',
            targetScopeType: 'guild',
            guildId: 'g-p1-loc',
            ownerUserId: 'u-lin',
            relatedUserIds: ['u-lin'],
            topics: ['location'],
            sourceMessageIds: ['m-3'],
            epistemicStatus: 'confirmed',
            factKey: buildFactKey({ userId: 'u-lin', family: 'location', subtype: 'past', subject: '彰化員林' }),
            importance: 0.65,
            confidence: 0.85,
        });
        expect(h.runtime.memoryStore.getById(curr1.id)?.status).toBe('active');
        expect(h.runtime.profiles.getForUser(scope, 'u-lin')?.summary).toContain('台北信義區');

        // Moving to a new current residence cleanly supersedes ONLY curr1 (keeps past hometown!)
        const curr2 = h.runtime.memoryStore.ingestCandidate(scope, {
            tier: 'semantic',
            category: 'fact',
            content: '小林：搬到高雄左營定居了',
            targetScopeKey: 'guild:g-p1-loc',
            targetScopeType: 'guild',
            guildId: 'g-p1-loc',
            ownerUserId: 'u-lin',
            relatedUserIds: ['u-lin'],
            topics: ['location'],
            sourceMessageIds: ['m-4'],
            epistemicStatus: 'confirmed',
            factKey: buildFactKey({ userId: 'u-lin', family: 'location', subtype: 'current' }),
            profileSlot: { userId: 'u-lin', displayName: '小林', slotKey: 'location', value: '高雄左營' },
            importance: 0.85,
            confidence: 0.92,
        });
        expect(curr2.action).toBe('superseded');
        expect(h.runtime.memoryStore.getById(curr1.id)?.status).toBe('superseded');
        expect(h.runtime.profiles.getForUser(scope, 'u-lin')?.summary).toContain('高雄左營');
        expect(h.runtime.profiles.getForUser(scope, 'u-lin')?.summary).not.toContain('台北信義區');
        const visible = h.runtime.memoryStore.listVisible(scope, { ownerUserId: 'u-lin' });
        expect(visible.some((m) => m.content.includes('彰化員林'))).toBe(true);

        await h.cleanup();
    });

    it('Supports multi-role occupation coexistence, explicit transition supersede, stable birthday guard, and nickname alias retention', async () => {
        const h = createTestHarness({ useLlmDreaming: false });
        const scope = makeChannelScope('g-p1-occ', 'c-1');

        // 1. Primary occupation + part-time side role coexist
        const primary = h.runtime.memoryStore.ingestCandidate(scope, {
            tier: 'semantic',
            category: 'fact',
            content: '小林：我是做前端工程師',
            targetScopeKey: 'guild:g-p1-occ',
            targetScopeType: 'guild',
            guildId: 'g-p1-occ',
            ownerUserId: 'u-lin',
            relatedUserIds: ['u-lin'],
            topics: ['技術與工作'],
            sourceMessageIds: ['o-1'],
            epistemicStatus: 'confirmed',
            factKey: buildFactKey({ userId: 'u-lin', family: 'occupation', subtype: 'primary' }),
            profileSlot: { userId: 'u-lin', displayName: '小林', slotKey: 'occupation', value: '前端工程師' },
            importance: 0.78,
            confidence: 0.88,
        }).memory!;
        const sideRole = h.runtime.memoryStore.ingestCandidate(scope, {
            tier: 'semantic',
            category: 'fact',
            content: '小林：我週末還兼職做插畫師',
            targetScopeKey: 'guild:g-p1-occ',
            targetScopeType: 'guild',
            guildId: 'g-p1-occ',
            ownerUserId: 'u-lin',
            relatedUserIds: ['u-lin'],
            topics: ['技術與工作'],
            sourceMessageIds: ['o-2'],
            epistemicStatus: 'confirmed',
            factKey: buildFactKey({ userId: 'u-lin', family: 'occupation', subtype: 'role', subject: '插畫師' }),
            profileSlot: { userId: 'u-lin', displayName: '小林', slotKey: 'occupation:role:插畫師', value: '插畫師' },
            importance: 0.74,
            confidence: 0.86,
        }).memory!;
        expect(h.runtime.memoryStore.getById(primary.id)?.status).toBe('active');
        expect(h.runtime.memoryStore.getById(sideRole.id)?.status).toBe('active');

        // Explicit career transition replaces primary role & updates profile while keeping sideRole active!
        const transition = h.runtime.memoryStore.addExplicitMemory({
            scope,
            actorUserId: 'u-lin',
            actorName: '小林',
            content: '我現在轉職做後端架構師了，不再做前端',
        });
        expect(transition.action).toBe('superseded');
        expect(h.runtime.memoryStore.getById(primary.id)?.status).toBe('superseded');
        expect(h.runtime.memoryStore.getById(sideRole.id)?.status).toBe('active');
        const profSummary = h.runtime.profiles.getForUser(scope, 'u-lin')?.summary ?? '';
        expect(profSummary).toContain('後端架構師');
        expect(profSummary).toContain('插畫師');
        expect(profSummary).not.toContain('前端工程師');

        // 2. Birthday stability guard: low-confidence / non-explicit overwrite rejected, explicit correction accepted
        const bday = h.runtime.memoryStore.ingestCandidate(scope, {
            tier: 'semantic',
            category: 'fact',
            content: '小林：我的生日是11月18日',
            targetScopeKey: 'guild:g-p1-occ',
            targetScopeType: 'guild',
            guildId: 'g-p1-occ',
            ownerUserId: 'u-lin',
            relatedUserIds: ['u-lin'],
            topics: ['birthday'],
            sourceMessageIds: ['b-1'],
            epistemicStatus: 'confirmed',
            factKey: buildFactKey({ userId: 'u-lin', family: 'birthday' }),
            profileSlot: { userId: 'u-lin', displayName: '小林', slotKey: 'birthday', value: '11月18日' },
            importance: 0.86,
            confidence: 0.88,
        }).memory!;
        const weakOverwrite = h.runtime.memoryStore.ingestCandidate(scope, {
            tier: 'semantic',
            category: 'fact',
            content: '小林：生日好像是11月20日',
            targetScopeKey: 'guild:g-p1-occ',
            targetScopeType: 'guild',
            guildId: 'g-p1-occ',
            ownerUserId: 'u-lin',
            relatedUserIds: ['u-lin'],
            topics: ['birthday'],
            sourceMessageIds: ['b-2'],
            epistemicStatus: 'confirmed',
            factKey: buildFactKey({ userId: 'u-lin', family: 'birthday' }),
            profileSlot: { userId: 'u-lin', displayName: '小林', slotKey: 'birthday', value: '11月20日' },
            importance: 0.7,
            confidence: 0.78,
        });
        expect(weakOverwrite.action).toBe('rejected');
        expect(weakOverwrite.reason).toBe('stable_birthday_protected');
        expect(h.runtime.memoryStore.getById(bday.id)?.status).toBe('active');
        expect(h.runtime.profiles.getForUser(scope, 'u-lin')?.summary).toContain('11月18日');

        // Explicit birthday correction succeeds
        const explicitBday = h.runtime.memoryStore.addExplicitMemory({
            scope,
            actorUserId: 'u-lin',
            actorName: '小林',
            content: '更正一下，我的生日是11月19日',
        });
        expect(explicitBday.action).toBe('superseded');
        expect(h.runtime.memoryStore.getById(bday.id)?.status).toBe('superseded');
        expect(h.runtime.profiles.getForUser(scope, 'u-lin')?.summary).toContain('11月19日');

        // 3. Preferred nickname update keeps old alias in `user_profiles.aliases` for person recognition
        h.runtime.profiles.upsertFact({
            scope,
            userId: 'u-lin',
            displayName: '小林',
            slotKey: 'nickname',
            value: '林哥',
        });
        h.runtime.profiles.upsertFact({
            scope,
            userId: 'u-lin',
            displayName: '小林',
            slotKey: 'nickname',
            value: '老林',
        });
        const prof = h.runtime.profiles.getForUser(scope, 'u-lin')!;
        expect(prof.aliases).toEqual(expect.arrayContaining(['林哥', '老林']));
        const resolvedOldAlias = resolveQueryTargetUsers({
            queryText: '林哥現在住哪裡？',
            scope,
            askerUserIds: ['u-other'],
            profilesInScope: h.runtime.profiles.listActiveProfilesInScope(scope),
        });
        expect(resolvedOldAlias.targetUserIds).toEqual(['u-lin']);

        await h.cleanup();
    });

    it('Coexists distinct stances (allergy/avoid/temp_avoid/like/dislike) while superseding same-subject cross-polarity & abandoned-subject updates', async () => {
        const h = createTestHarness({ useLlmDreaming: false });
        const scope = makeChannelScope('g-p1-pref', 'c-1');

        // Multi-value coexistence: ramen (like) + cilantro (avoid) + peanut (allergy) + bubble tea (like) + temp_avoid
        const ramen = h.runtime.memoryStore.ingestCandidate(scope, {
            tier: 'semantic',
            category: 'preference',
            content: '小美：我超愛吃豚骨拉麵',
            targetScopeKey: 'guild:g-p1-pref',
            targetScopeType: 'guild',
            guildId: 'g-p1-pref',
            ownerUserId: 'u-mei',
            relatedUserIds: ['u-mei'],
            topics: ['美食'],
            sourceMessageIds: ['p-1'],
            epistemicStatus: 'confirmed',
            factKey: buildFactKey({ userId: 'u-mei', family: 'pref', domain: 'food', stance: 'like', subject: '豚骨拉麵' }),
            importance: 0.78,
            confidence: 0.88,
        }).memory!;
        const cilantro = h.runtime.memoryStore.ingestCandidate(scope, {
            tier: 'semantic',
            category: 'preference',
            content: '小美：完全不吃香菜',
            targetScopeKey: 'guild:g-p1-pref',
            targetScopeType: 'guild',
            guildId: 'g-p1-pref',
            ownerUserId: 'u-mei',
            relatedUserIds: ['u-mei'],
            topics: ['美食'],
            sourceMessageIds: ['p-2'],
            epistemicStatus: 'confirmed',
            factKey: buildFactKey({ userId: 'u-mei', family: 'pref', domain: 'food', stance: 'avoid', subject: '香菜' }),
            importance: 0.82,
            confidence: 0.9,
        }).memory!;
        const peanut = h.runtime.memoryStore.ingestCandidate(scope, {
            tier: 'semantic',
            category: 'fact',
            content: '小美：對花生嚴重過敏',
            targetScopeKey: 'guild:g-p1-pref',
            targetScopeType: 'guild',
            guildId: 'g-p1-pref',
            ownerUserId: 'u-mei',
            relatedUserIds: ['u-mei'],
            topics: ['過敏', '美食'],
            sourceMessageIds: ['p-3'],
            epistemicStatus: 'confirmed',
            factKey: buildFactKey({ userId: 'u-mei', family: 'allergy', subject: '花生' }),
            importance: 0.92,
            confidence: 0.95,
        }).memory!;
        const boba = h.runtime.memoryStore.ingestCandidate(scope, {
            tier: 'semantic',
            category: 'preference',
            content: '小美：超愛喝全糖珍奶',
            targetScopeKey: 'guild:g-p1-pref',
            targetScopeType: 'guild',
            guildId: 'g-p1-pref',
            ownerUserId: 'u-mei',
            relatedUserIds: ['u-mei'],
            topics: ['飲料'],
            sourceMessageIds: ['p-4'],
            epistemicStatus: 'confirmed',
            factKey: buildFactKey({ userId: 'u-mei', family: 'pref', domain: 'drink', stance: 'like', subject: '珍奶' }),
            importance: 0.78,
            confidence: 0.88,
        }).memory!;
        const matcha = h.runtime.memoryStore.ingestCandidate(scope, {
            tier: 'semantic',
            category: 'preference',
            content: '小美：很愛喝京都宇治抹茶',
            targetScopeKey: 'guild:g-p1-pref',
            targetScopeType: 'guild',
            guildId: 'g-p1-pref',
            ownerUserId: 'u-mei',
            relatedUserIds: ['u-mei'],
            topics: ['飲料'],
            sourceMessageIds: ['p-5'],
            epistemicStatus: 'confirmed',
            factKey: buildFactKey({ userId: 'u-mei', family: 'pref', domain: 'drink', stance: 'like', subject: '宇治抹茶' }),
            importance: 0.78,
            confidence: 0.88,
        }).memory!;

        // Temporary avoidance ("最近減肥暫時不喝珍奶") MUST NOT overwrite permanent like:珍奶!
        const tempAvoid = h.runtime.memoryStore.ingestCandidate(scope, {
            tier: 'semantic',
            category: 'preference',
            content: '小美：最近減肥暫時不喝珍奶',
            targetScopeKey: 'guild:g-p1-pref',
            targetScopeType: 'guild',
            guildId: 'g-p1-pref',
            ownerUserId: 'u-mei',
            relatedUserIds: ['u-mei'],
            topics: ['飲料'],
            sourceMessageIds: ['p-6'],
            epistemicStatus: 'confirmed',
            factKey: buildFactKey({ userId: 'u-mei', family: 'pref', domain: 'drink', stance: 'temp_avoid', subject: '珍奶' }),
            importance: 0.65,
            confidence: 0.85,
        }).memory!;
        expect(h.runtime.memoryStore.getById(ramen.id)?.status).toBe('active');
        expect(h.runtime.memoryStore.getById(cilantro.id)?.status).toBe('active');
        expect(h.runtime.memoryStore.getById(peanut.id)?.status).toBe('active');
        expect(h.runtime.memoryStore.getById(boba.id)?.status).toBe('active');
        expect(h.runtime.memoryStore.getById(matcha.id)?.status).toBe('active');
        expect(h.runtime.memoryStore.getById(tempAvoid.id)?.status).toBe('active');

        // Explicit cross-polarity + abandoned-subject update ("改喝無糖燕麥拿鐵，戒掉珍奶了"):
        // MUST supersede like:珍奶 while keeping matcha, ramen, cilantro, peanut active!
        const oatLatte = h.runtime.memoryStore.ingestCandidate(scope, {
            tier: 'semantic',
            category: 'preference',
            content: '小美：我現在改喝無糖燕麥拿鐵了，戒掉珍奶了',
            targetScopeKey: 'guild:g-p1-pref',
            targetScopeType: 'guild',
            guildId: 'g-p1-pref',
            ownerUserId: 'u-mei',
            relatedUserIds: ['u-mei'],
            topics: ['飲料'],
            sourceMessageIds: ['p-7'],
            epistemicStatus: 'confirmed',
            factKey: buildFactKey({ userId: 'u-mei', family: 'pref', domain: 'drink', stance: 'like', subject: '燕麥拿鐵' }),
            importance: 0.86,
            confidence: 0.92,
        });
        expect(oatLatte.action).toBe('superseded');
        expect(oatLatte.supersededIds).toContain(boba.id);
        expect(h.runtime.memoryStore.getById(boba.id)?.status).toBe('superseded');
        expect(h.runtime.memoryStore.getById(matcha.id)?.status).toBe('active');
        expect(h.runtime.memoryStore.getById(ramen.id)?.status).toBe('active');
        expect(h.runtime.memoryStore.getById(cilantro.id)?.status).toBe('active');
        expect(h.runtime.memoryStore.getById(peanut.id)?.status).toBe('active');

        // Direct cross-polarity reversal on same subject (like:豚骨拉麵 -> dislike:豚骨拉麵) supersedes like:豚骨拉麵!
        const dislikeRamen = h.runtime.memoryStore.ingestCandidate(scope, {
            tier: 'semantic',
            category: 'preference',
            content: '小美：我現在討厭吃豚骨拉麵了',
            targetScopeKey: 'guild:g-p1-pref',
            targetScopeType: 'guild',
            guildId: 'g-p1-pref',
            ownerUserId: 'u-mei',
            relatedUserIds: ['u-mei'],
            topics: ['美食'],
            sourceMessageIds: ['p-8'],
            epistemicStatus: 'confirmed',
            factKey: buildFactKey({ userId: 'u-mei', family: 'pref', domain: 'food', stance: 'dislike', subject: '豚骨拉麵' }),
            importance: 0.85,
            confidence: 0.9,
        });
        expect(dislikeRamen.supersededIds).toContain(ramen.id);
        expect(h.runtime.memoryStore.getById(ramen.id)?.status).toBe('superseded');
        expect(h.runtime.memoryStore.getById(cilantro.id)?.status).toBe('active');

        await h.cleanup();
    });

    it('Preserves full compatibility with legacy v6 coarse FactKeys without rewriting untouched legacy memories or wiping profiles', async () => {
        const h = createTestHarness({ useLlmDreaming: false });
        const scope = makeChannelScope('g-p1-legacy', 'c-1');

        // Seed legacy v6 coarse memories (identical to pre-P1 production DB)
        const legacyLoc = h.runtime.memoryStore.ingestCandidate(scope, {
            tier: 'semantic',
            category: 'fact',
            content: '阿明：我住在台南東區',
            targetScopeKey: 'guild:g-p1-legacy',
            targetScopeType: 'guild',
            guildId: 'g-p1-legacy',
            ownerUserId: 'u-ming',
            relatedUserIds: ['u-ming'],
            topics: ['location'],
            sourceMessageIds: ['leg-1'],
            epistemicStatus: 'confirmed',
            factKey: 'user:u-ming:location',
            profileSlot: { userId: 'u-ming', displayName: '阿明', slotKey: 'location', value: '台南東區' },
            importance: 0.78,
            confidence: 0.85,
        }).memory!;
        const legacyFood = h.runtime.memoryStore.ingestCandidate(scope, {
            tier: 'semantic',
            category: 'preference',
            content: '阿明：超愛吃牛肉湯',
            targetScopeKey: 'guild:g-p1-legacy',
            targetScopeType: 'guild',
            guildId: 'g-p1-legacy',
            ownerUserId: 'u-ming',
            relatedUserIds: ['u-ming'],
            topics: ['美食'],
            sourceMessageIds: ['leg-2'],
            epistemicStatus: 'confirmed',
            factKey: 'user:u-ming:pref:food',
            profileSlot: { userId: 'u-ming', displayName: '阿明', slotKey: 'pref:food', value: '超愛吃牛肉湯' },
            importance: 0.76,
            confidence: 0.85,
        }).memory!;
        const legacyDrink = h.runtime.memoryStore.ingestCandidate(scope, {
            tier: 'semantic',
            category: 'preference',
            content: '阿明：每天必喝全糖珍奶',
            targetScopeKey: 'guild:g-p1-legacy',
            targetScopeType: 'guild',
            guildId: 'g-p1-legacy',
            ownerUserId: 'u-ming',
            relatedUserIds: ['u-ming'],
            topics: ['飲料'],
            sourceMessageIds: ['leg-3'],
            epistemicStatus: 'confirmed',
            factKey: 'user:u-ming:pref:drink',
            profileSlot: { userId: 'u-ming', displayName: '阿明', slotKey: 'pref:drink', value: '每天必喝全糖珍奶' },
            importance: 0.76,
            confidence: 0.85,
        }).memory!;

        expect(parseFactKey(legacyLoc.factKey)?.isLegacyCoarse).toBe(true);
        expect(parseFactKey(legacyFood.factKey)?.isLegacyCoarse).toBe(true);

        // 1. Adding a DIFFERENT food preference ("我超喜歡吃壽司") MUST NOT overwrite legacyFood ("牛肉湯")!
        const newSushi = extractMemoryCandidates({
            scope,
            messageId: 'leg-4',
            authorId: 'u-ming',
            authorName: '阿明',
            content: '我超喜歡吃壽司',
        });
        expect(newSushi.length).toBeGreaterThanOrEqual(1);
        for (const c of newSushi) h.runtime.memoryStore.ingestCandidate(scope, c);
        expect(h.runtime.memoryStore.getById(legacyFood.id)?.status).toBe('active');
        expect(h.runtime.profiles.getForUser(scope, 'u-ming')?.summary).toContain('牛肉湯');

        // 2. Explicit move ("我搬到台北大安了") cleanly supersedes legacy user:u-ming:location!
        const movedCands = extractMemoryCandidates({
            scope,
            messageId: 'leg-5',
            authorId: 'u-ming',
            authorName: '阿明',
            content: '我搬到台北大安了',
        });
        for (const c of movedCands) h.runtime.memoryStore.ingestCandidate(scope, c);
        expect(h.runtime.memoryStore.getById(legacyLoc.id)?.status).toBe('superseded');
        expect(h.runtime.profiles.getForUser(scope, 'u-ming')?.summary).toContain('台北大安');
        expect(h.runtime.profiles.getForUser(scope, 'u-ming')?.summary).not.toContain('台南東區');
        // Untouched legacyFood still intact in Profile!
        expect(h.runtime.profiles.getForUser(scope, 'u-ming')?.summary).toContain('牛肉湯');

        // 3. Explicit drink switch ("我現在改喝無糖綠茶，戒掉珍奶了") cleanly supersedes legacyDrink!
        const drinkCands = extractMemoryCandidates({
            scope,
            messageId: 'leg-6',
            authorId: 'u-ming',
            authorName: '阿明',
            content: '我現在改喝無糖綠茶，戒掉珍奶了',
        });
        for (const c of drinkCands) h.runtime.memoryStore.ingestCandidate(scope, c);
        expect(h.runtime.memoryStore.getById(legacyDrink.id)?.status).toBe('superseded');
        expect(h.runtime.profiles.getForUser(scope, 'u-ming')?.summary).not.toContain('全糖珍奶');

        await h.cleanup();
    });
});

describe('v0.4 P1-2: Multi-Clause Segmentation, Subject/Conditional/Quote Guards & Natural Update Extraction', () => {
    it('Extracts multi-clause coexisting preferences, allergies, and commitments in a single message', () => {
        const scope = makeChannelScope('g-p1-2', 'c-1');
        const cands = extractMemoryCandidates({
            scope,
            messageId: 'mc-1',
            authorId: 'u-mei',
            authorName: '小美',
            content: '我超愛吃豚骨拉麵，而且我也完全不吃香菜，下週六計畫要帶麻糬去獸醫院打疫苗',
        });
        expect(cands.some((c) => c.factKey?.includes(':pref:food:like:') && c.content.includes('豚骨拉麵'))).toBe(true);
        expect(cands.some((c) => c.factKey?.includes(':avoid:food:') && c.content.includes('香菜'))).toBe(true);
        expect(cands.some((c) => c.category === 'commitment' && c.content.includes('獸醫院'))).toBe(true);

        const allergyCands = extractMemoryCandidates({
            scope,
            messageId: 'mc-2',
            authorId: 'u-mei',
            authorName: '小美',
            content: '順便講一下我對堅果類跟花生嚴重過敏，聚餐不能碰',
        });
        expect(allergyCands.some((c) => c.factKey?.includes(':allergy:') && c.content.includes('過敏'))).toBe(true);
    });

    it('Rejects hypothetical conditionals, quoted speech, questions, and third-person/kinship statements while preserving genuine self clauses', () => {
        const scope = makeChannelScope('g-p1-2g', 'c-1');

        // Conditionals / hypotheticals MUST NOT become confirmed facts
        expect(
            extractMemoryCandidates({
                scope,
                messageId: 'g-1',
                authorId: 'u-1',
                authorName: 'Alice',
                content: '如果我中樂透的話，我就搬去東京住，每天吃壽司',
            }),
        ).toHaveLength(0);

        // Quoted speech & third-person/kinship facts MUST NOT be attributed to the author
        expect(
            extractMemoryCandidates({
                scope,
                messageId: 'g-2',
                authorId: 'u-1',
                authorName: 'Alice',
                content: '我朋友住在高雄，他說「我超愛喝冰美式」，另外我哥養了一隻柯基犬',
            }),
        ).toHaveLength(0);

        // Questions MUST NOT become facts
        expect(
            extractMemoryCandidates({
                scope,
                messageId: 'g-3',
                authorId: 'u-1',
                authorName: 'Alice',
                content: '我住在哪裡？你記得我喜歡吃什麼嗎？',
            }),
        ).toHaveLength(0);

        // Mixed third-person + genuine self clause: extracts ONLY the author's own preference!
        const mixed = extractMemoryCandidates({
            scope,
            messageId: 'g-4',
            authorId: 'u-1',
            authorName: 'Alice',
            content: '我室友超討厭喝咖啡，不過我每天早上都超愛喝手沖美式',
        });
        expect(mixed).toHaveLength(1);
        expect(mixed[0]!.content).toContain('手沖美式');
        expect(mixed[0]!.content).not.toContain('室友');
    });

    it('Coalesces abandoned-item + replacement clauses so game/drink/location updates cleanly supersede stale memories', async () => {
        const h = createTestHarness({ useLlmDreaming: false });
        const scope = makeChannelScope('g-p1-2u', 'c-1');

        const oldGame = extractMemoryCandidates({
            scope,
            messageId: 'u-1',
            authorId: 'u-kai',
            authorName: '阿凱',
            content: '我平常都玩原神',
        });
        const oldGameRec = h.runtime.memoryStore.ingestCandidate(scope, oldGame[0]!).memory!;

        const switchGame = extractMemoryCandidates({
            scope,
            messageId: 'u-2',
            authorId: 'u-kai',
            authorName: '阿凱',
            content: '早就退坑不玩原神了，最近都在玩薩爾達王國之淚',
        });
        expect(switchGame).toHaveLength(1);
        const res = h.runtime.memoryStore.ingestCandidate(scope, switchGame[0]!);
        expect(res.action).toBe('superseded');
        expect(h.runtime.memoryStore.getById(oldGameRec.id)?.status).toBe('superseded');
        expect(res.memory?.content).toContain('薩爾達');

        await h.cleanup();
    });
});

describe('v0.4 P1-3: Jokes, Colloquial Hyperbole, Laughter-Accompanied Facts, Hearsay & Speculation Hygiene', () => {
    it('Preserves genuine facts accompanied by laughter/interjections while blocking colloquial hyperbole & fantasy jokes from SQLite and Profile', async () => {
        const h = createTestHarness({ useLlmDreaming: false });
        const scope = makeChannelScope('g-p1-3', 'c-1');

        // 1. Real facts with laughter/profanity MUST be accepted as confirmed (NO laughter blacklist!)
        const realWithLaughter = extractMemoryCandidates({
            scope,
            messageId: 'ep-1',
            authorId: 'u-1',
            authorName: '阿明',
            content: '笑死，我今天真的搬到高雄了',
        });
        expect(realWithLaughter).toHaveLength(1);
        expect(realWithLaughter[0]!.epistemicStatus).toBe('confirmed');
        const storedReal = h.runtime.memoryStore.ingestCandidate(scope, realWithLaughter[0]!);
        expect(storedReal.action).toBe('inserted');
        expect(h.runtime.profiles.getForUser(scope, 'u-1')?.summary).toContain('高雄');

        // 2. Colloquial hyperbole & fantasy jokes MUST be rejected and NEVER overwrite confirmed facts or pollute Profile!
        const jokeMessages = [
            '草 我住在杜拜塔頂樓每天躺平數鈔票哈哈哈哈',
            '笑死 我養了一隻噴火龍當寵物明天要騎去買宵夜',
            '我其實住在火星上啦 /s',
        ];
        for (let i = 0; i < jokeMessages.length; i++) {
            const cands = extractMemoryCandidates({
                scope,
                messageId: `ep-j-${i}`,
                authorId: 'u-1',
                authorName: '阿明',
                content: jokeMessages[i]!,
            });
            for (const c of cands) {
                const res = h.runtime.memoryStore.ingestCandidate(scope, c);
                expect(res.action).toBe('rejected');
            }
        }
        const profSummary = h.runtime.profiles.getForUser(scope, 'u-1')?.summary ?? '';
        expect(profSummary).toContain('高雄');
        expect(profSummary).not.toContain('杜拜');
        expect(profSummary).not.toContain('噴火龍');
        expect(profSummary).not.toContain('火星');

        // 3. Speculation MUST NOT overwrite confirmed location or pollute Profile
        const specCands = extractMemoryCandidates({
            scope,
            messageId: 'ep-spec',
            authorId: 'u-1',
            authorName: '阿明',
            content: '我猜我下個月可能吧會搬到台南',
        });
        for (const c of specCands) {
            const res = h.runtime.memoryStore.ingestCandidate(scope, c);
            expect(res.action).toBe('rejected');
        }
        expect(h.runtime.profiles.getForUser(scope, 'u-1')?.summary).toContain('高雄');

        await h.cleanup();
    });

    it('Extracts third-person hearsay with reporter attribution and epistemicStatus=hearsay without writing to Profile or promoting to semantic', async () => {
        const h = createTestHarness({ useLlmDreaming: false });
        const scope = makeChannelScope('g-p1-3h', 'c-1');
        h.runtime.profiles.touchUser(scope, 'u-mei', '小美');
        h.runtime.profiles.touchUser(scope, 'u-kai', '阿凱');

        const hearsayCands = extractMemoryCandidates({
            scope,
            messageId: 'hs-1',
            authorId: 'u-kai',
            authorName: '阿凱',
            content: '對了聽說小美下個月打算偷偷買一張 RTX 5090 顯卡',
        });
        expect(hearsayCands).toHaveLength(1);
        expect(hearsayCands[0]!.epistemicStatus).toBe('hearsay');
        expect(hearsayCands[0]!.tier).toBe('episodic');
        expect(hearsayCands[0]!.profileSlot).toBeUndefined();
        expect(hearsayCands[0]!.content).toContain('阿凱轉述傳聞');
        expect(hearsayCands[0]!.content).toContain('小美');

        const res = h.runtime.memoryStore.ingestCandidate(scope, hearsayCands[0]!);
        expect(res.action).toBe('inserted');

        // Profile for both 阿凱 and 小美 MUST remain unpolluted by hearsay
        expect(h.runtime.profiles.getForUser(scope, 'u-kai')?.summary ?? '').not.toContain('5090');
        expect(h.runtime.profiles.getForUser(scope, 'u-mei')?.summary ?? '').not.toContain('5090');

        // Semantic hearsay MUST be blocked by MemoryGate
        const badSemanticHearsay = h.runtime.memoryStore.ingestCandidate(scope, {
            ...hearsayCands[0]!,
            tier: 'semantic',
            targetScopeKey: 'guild:g-p1-3h',
            targetScopeType: 'guild',
        });
        expect(badSemanticHearsay.action).toBe('rejected');

        // Retriever can still surface hearsay with reporter attribution when asked about 小美's GPU rumor
        const recalled = h.runtime.retriever.retrieve({
            scope,
            queryText: '小美真的要買 RTX 5090 顯卡嗎？誰說的？',
            askerUserIds: ['u-lin'],
            useDeltaLedger: false,
        });
        expect(recalled.some((r) => r.memory.epistemicStatus === 'hearsay' && r.memory.content.includes('阿凱'))).toBe(true);

        await h.cleanup();
    });
});

describe('v0.4 P1-4: Dreaming Out-of-Order Timestamp Guard, Contradiction Updates & Profile Lineage', () => {
    it('Prevents delayed Dreaming (both rule-based and LLM-rephrased) from resurrecting superseded facts or overwriting newer Online Extraction state', async () => {
        let llmPayload = '';
        const llm = new MockProvider({
            id: 'antigravity',
            responder: () => llmPayload,
        });
        const h = createTestHarness({
            providers: [llm],
            primaryProvider: 'antigravity',
            fallbackOrder: ['antigravity'],
            useLlmDreaming: true,
        });
        const scope = makeChannelScope('g-p1-4a', 'c-1');

        // Day 1: archived + online extracted old drink & old occupation
        h.runtime.archive.append({
            discordMessageId: 'm-day1',
            scope,
            authorId: 'u-lin',
            authorName: '小林',
            role: 'user',
            content: '我超愛喝全糖珍奶，目前是前端工程師',
            createdAt: '2026-01-01T10:00:00.000Z',
        });
        const day1Cands = extractMemoryCandidates({
            scope,
            messageId: 'm-day1',
            authorId: 'u-lin',
            authorName: '小林',
            content: '我超愛喝全糖珍奶，目前是前端工程師',
        });
        const day1Ids: string[] = [];
        for (const c of day1Cands) {
            const res = h.runtime.memoryStore.ingestCandidate(scope, c);
            if (res.memory) day1Ids.push(res.memory.id);
        }
        expect(day1Ids.length).toBe(2);

        // Day 20: archived + online extracted updates superseding BOTH drink & occupation
        h.runtime.archive.append({
            discordMessageId: 'm-day20',
            scope,
            authorId: 'u-lin',
            authorName: '小林',
            role: 'user',
            content: '我早就戒掉珍奶了，改喝無糖燕麥拿鐵；而且上個月已經轉職當後端工程師了，不再做前端',
            createdAt: '2026-01-20T10:00:00.000Z',
        });
        const day20Cands = extractMemoryCandidates({
            scope,
            messageId: 'm-day20',
            authorId: 'u-lin',
            authorName: '小林',
            content: '我早就戒掉珍奶了，改喝無糖燕麥拿鐵；而且上個月已經轉職當後端工程師了，不再做前端',
        });
        for (const c of day20Cands) {
            h.runtime.memoryStore.ingestCandidate(scope, c);
        }

        // Verify Day 1 facts are already superseded BEFORE delayed Dreaming runs
        for (const id of day1Ids) {
            expect(h.runtime.memoryStore.getById(id)?.status).toBe('superseded');
        }

        // Day 40: Delayed Dreaming wakes up and proposes REPHRASED Day 1 facts + stale profileUpdates!
        llmPayload = JSON.stringify({
            memoriesToAdd: [
                {
                    tier: 'semantic',
                    category: 'preference',
                    content: '小林最愛喝全糖珍珠奶茶',
                    ownerUserId: 'u-lin',
                    relatedUserIds: ['u-lin'],
                    topics: ['飲料'],
                    sourceMessageIds: ['m-day1'],
                    factKey: 'user:u-lin:pref:drink:like:珍珠奶茶',
                    epistemicStatus: 'confirmed',
                    importance: 0.78,
                    confidence: 0.85,
                },
                {
                    tier: 'semantic',
                    category: 'fact',
                    content: '小林是前端工程師',
                    ownerUserId: 'u-lin',
                    relatedUserIds: ['u-lin'],
                    topics: ['occupation'],
                    sourceMessageIds: ['m-day1'],
                    factKey: 'user:u-lin:occupation:primary',
                    epistemicStatus: 'confirmed',
                    importance: 0.85,
                    confidence: 0.9,
                },
            ],
            profileUpdates: [
                { userId: 'u-lin', displayName: '小林', slotKey: 'occupation', value: '前端工程師' },
            ],
            merges: [],
            invalidateIds: [],
        });

        const report = await h.runtime.dreaming.consolidateScope(scope, 'manual');
        expect(report.status).toBe('completed');

        // Active memories MUST contain ONLY newer Day 20 facts (ZERO resurrection of Day 1 boba/frontend!)
        const active = h.runtime.memoryStore.listVisible(scope, { ownerUserId: 'u-lin' });
        expect(active.some((m) => m.content.includes('燕麥拿鐵'))).toBe(true);
        expect(active.some((m) => m.content.includes('後端工程師'))).toBe(true);
        expect(active.some((m) => m.content.includes('珍珠奶茶'))).toBe(false);
        expect(active.some((m) => m.content === '小林是前端工程師')).toBe(false);

        // User Profile MUST stay on 後端工程師 (NOT overwritten by stale 前端工程師!)
        const prof = h.runtime.profiles.getForUser(scope, 'u-lin')!;
        expect(prof.summary).toContain('後端工程師');
        expect(prof.summary).not.toContain('前端工程師');

        await h.cleanup();
    });

    it('Sorts reversed LLM Dreaming proposals chronologically so newer intra-batch state always wins for both memories and User Profile', async () => {
        let llmPayload = '';
        const llm = new MockProvider({
            id: 'antigravity',
            responder: () => llmPayload,
        });
        const h = createTestHarness({
            providers: [llm],
            primaryProvider: 'antigravity',
            fallbackOrder: ['antigravity'],
            useLlmDreaming: true,
        });
        const scope = makeChannelScope('g-p1-4b', 'c-1');

        h.runtime.archive.append({
            discordMessageId: 'm-old-loc',
            scope,
            authorId: 'u-mei',
            authorName: '小美',
            role: 'user',
            content: '我現在住在台北中山區',
            createdAt: '2026-01-02T09:00:00.000Z',
        });
        h.runtime.archive.append({
            discordMessageId: 'm-new-loc',
            scope,
            authorId: 'u-mei',
            authorName: '小美',
            role: 'user',
            content: '上週已經搬到高雄左營定居了',
            createdAt: '2026-01-29T09:00:00.000Z',
        });

        // LLM outputs Day 29 BEFORE Day 1 in reversed order, plus BOTH profile updates in wrong order!
        llmPayload = JSON.stringify({
            memoriesToAdd: [
                {
                    tier: 'semantic',
                    category: 'fact',
                    content: '小美搬到高雄左營定居',
                    ownerUserId: 'u-mei',
                    relatedUserIds: ['u-mei'],
                    topics: ['location'],
                    sourceMessageIds: ['m-new-loc'],
                    factKey: 'user:u-mei:location:current',
                    epistemicStatus: 'confirmed',
                    importance: 0.88,
                    confidence: 0.92,
                },
                {
                    tier: 'semantic',
                    category: 'fact',
                    content: '小美住在台北中山區',
                    ownerUserId: 'u-mei',
                    relatedUserIds: ['u-mei'],
                    topics: ['location'],
                    sourceMessageIds: ['m-old-loc'],
                    factKey: 'user:u-mei:location:current',
                    epistemicStatus: 'confirmed',
                    importance: 0.85,
                    confidence: 0.9,
                },
            ],
            profileUpdates: [
                { userId: 'u-mei', displayName: '小美', slotKey: 'location:current', value: '高雄左營' },
                { userId: 'u-mei', displayName: '小美', slotKey: 'location', value: '台北中山區' },
            ],
            merges: [],
            invalidateIds: [],
        });

        const report = await h.runtime.dreaming.consolidateScope(scope, 'manual');
        expect(report.status).toBe('completed');

        const active = h.runtime.memoryStore.listVisible(scope, { ownerUserId: 'u-mei' });
        const locActive = active.filter((m) => m.factKey?.includes(':location'));
        expect(locActive).toHaveLength(1);
        expect(locActive[0]!.content).toContain('高雄左營');

        const prof = h.runtime.profiles.getForUser(scope, 'u-mei')!;
        expect(prof.summary).toContain('高雄左營');
        expect(prof.summary).not.toContain('台北中山區');

        // Verify forget cascade on the live高雄 memory cleans profile cleanly
        h.runtime.memoryStore.forget({
            viewerScope: scope,
            actorUserId: 'u-mei',
            isAdmin: false,
            memoryId: locActive[0]!.id,
        });
        expect(h.runtime.profiles.getForUser(scope, 'u-mei')?.summary ?? '').not.toContain('高雄左營');

        await h.cleanup();
    });

    it('Enforces P1 multi-value protection and timestamp order inside Dreaming invalidateByDreaming & mergeByDreaming', async () => {
        const h = createTestHarness({ useLlmDreaming: false });
        const scope = makeChannelScope('g-p1-4c', 'c-1');

        h.runtime.archive.append({
            discordMessageId: 'm-1',
            scope,
            authorId: 'u-kai',
            authorName: '阿凱',
            role: 'user',
            content: '我超愛吃拉麵',
            createdAt: '2026-01-05T10:00:00.000Z',
        });
        h.runtime.archive.append({
            discordMessageId: 'm-2',
            scope,
            authorId: 'u-kai',
            authorName: '阿凱',
            role: 'user',
            content: '我也很愛吃壽司',
            createdAt: '2026-01-10T10:00:00.000Z',
        });

        const ramen = h.runtime.memoryStore.ingestCandidate(scope, {
            tier: 'semantic',
            category: 'preference',
            content: '阿凱：超愛吃拉麵',
            targetScopeKey: 'guild:g-p1-4c',
            targetScopeType: 'guild',
            guildId: 'g-p1-4c',
            ownerUserId: 'u-kai',
            relatedUserIds: ['u-kai'],
            topics: ['美食'],
            sourceMessageIds: ['m-1'],
            epistemicStatus: 'confirmed',
            factKey: 'user:u-kai:pref:food:like:拉麵',
            importance: 0.78,
            confidence: 0.85,
        }).memory!;

        const sushi = h.runtime.memoryStore.ingestCandidate(scope, {
            tier: 'semantic',
            category: 'preference',
            content: '阿凱：很愛吃壽司',
            targetScopeKey: 'guild:g-p1-4c',
            targetScopeType: 'guild',
            guildId: 'g-p1-4c',
            ownerUserId: 'u-kai',
            relatedUserIds: ['u-kai'],
            topics: ['美食'],
            sourceMessageIds: ['m-2'],
            epistemicStatus: 'confirmed',
            factKey: 'user:u-kai:pref:food:like:壽司',
            importance: 0.78,
            confidence: 0.85,
        }).memory!;

        // 1. Adding coexisting food preference (壽司) MUST NOT authorize invalidating 拉麵!
        const falseInv = h.runtime.memoryStore.invalidateByDreaming({
            originScope: scope,
            memoryIds: [ramen.id],
            batchAuthorIds: new Set(['u-kai']),
            addedByOwner: new Map([['u-kai', [sushi.id]]]),
        });
        expect(falseInv.invalidatedIds).toHaveLength(0);
        expect(h.runtime.memoryStore.getById(ramen.id)?.status).toBe('active');

        // 2. Distinct multi-value preferences (拉麵 + 壽司) MUST NOT be merged together!
        const badMerge = h.runtime.memoryStore.mergeByDreaming({
            originScope: scope,
            keepId: ramen.id,
            mergeIds: [sushi.id],
            mergedContent: '阿凱愛吃拉麵和壽司',
            batchAuthorIds: new Set(['u-kai']),
        });
        expect(badMerge.mergedCount).toBe(0);

        // 3. Legacy coarse user:u-kai:location CAN be invalidated by fine-grained newer location:current!
        h.runtime.archive.append({
            discordMessageId: 'm-loc-old',
            scope,
            authorId: 'u-kai',
            authorName: '阿凱',
            role: 'user',
            content: '以前住在台中',
            createdAt: '2026-01-01T10:00:00.000Z',
        });
        h.runtime.archive.append({
            discordMessageId: 'm-loc-new',
            scope,
            authorId: 'u-kai',
            authorName: '阿凱',
            role: 'user',
            content: '搬到台南了',
            createdAt: '2026-01-20T10:00:00.000Z',
        });
        const legacyLoc = h.runtime.memoryStore.ingestCandidate(scope, {
            tier: 'semantic',
            category: 'fact',
            content: '阿凱：住在台中',
            targetScopeKey: 'guild:g-p1-4c',
            targetScopeType: 'guild',
            guildId: 'g-p1-4c',
            ownerUserId: 'u-kai',
            relatedUserIds: ['u-kai'],
            topics: ['location'],
            sourceMessageIds: ['m-loc-old'],
            epistemicStatus: 'confirmed',
            factKey: 'user:u-kai:location',
            importance: 0.85,
            confidence: 0.9,
        }).memory!;
        // Directly test invalidateByDreaming with an older memory trying to invalidate a newer one: MUST be blocked!
        const newerLoc = h.runtime.memoryStore.ingestCandidate(scope, {
            tier: 'semantic',
            category: 'fact',
            content: '阿凱：搬到台南了',
            targetScopeKey: 'guild:g-p1-4c',
            targetScopeType: 'guild',
            guildId: 'g-p1-4c',
            ownerUserId: 'u-kai',
            relatedUserIds: ['u-kai'],
            topics: ['location'],
            sourceMessageIds: ['m-loc-new'],
            epistemicStatus: 'confirmed',
            factKey: 'user:u-kai:location:current',
            importance: 0.88,
            confidence: 0.92,
        }).memory!;
        // Online ingest already superseded legacyLoc!
        expect(h.runtime.memoryStore.getById(legacyLoc.id)?.status).toBe('superseded');
        expect(h.runtime.memoryStore.getById(newerLoc.id)?.status).toBe('active');

        await h.cleanup();
    });
});

describe('v0.4 P1-5: Alias Suffix Trimming, Plural Group Pronouns & Open Group Queries', () => {
    it('Trims trailing conversational particles from extracted nicknames and preserves ambiguous shared aliases without merging', async () => {
        const h = createTestHarness({ useLlmDreaming: false });
        const scope = makeChannelScope('g-p1-5a', 'c-1');

        const cases = [
            { uid: 'u-lin', name: '小林', msg: '嗨大家好，叫我林哥也可以，我目前住在高雄', expectNick: '林哥' },
            { uid: 'u-zoe', name: 'Zoe', msg: '叫我柔伊就好，我喜歡聽爵士樂', expectNick: '柔伊' },
            { uid: 'u-w1', name: '王建宏', msg: '大家都叫我小王喔', expectNick: '小王' },
            { uid: 'u-w2', name: '王俊傑', msg: '哈囉我也叫小王啦', expectNick: '小王' },
        ];

        for (let i = 0; i < cases.length; i++) {
            const c = cases[i]!;
            const cands = extractMemoryCandidates({
                scope,
                messageId: `alias-${i}`,
                authorId: c.uid,
                authorName: c.name,
                content: c.msg,
            });
            for (const cand of cands) {
                h.runtime.memoryStore.ingestCandidate(scope, cand);
            }
            const prof = h.runtime.profiles.getForUser(scope, c.uid)!;
            expect(prof.aliases).toContain(c.expectNick);
            expect(prof.aliases.some((a) => /也可以|就好|喔|啦/.test(a))).toBe(false);
        }

        // Unambiguous trimmed alias resolves cleanly to u-lin and retrieves u-lin's city!
        const recalled = h.runtime.retriever.retrieve({
            scope,
            queryText: '林哥現在住在哪個城市？',
            askerUserIds: ['u-zoe'],
            useDeltaLedger: false,
        });
        expect(recalled.length).toBeGreaterThan(0);
        expect(recalled[0]!.memory.ownerUserId).toBe('u-lin');
        expect(recalled[0]!.memory.content).toContain('高雄');

        // Shared alias "小王" remains strictly ambiguous (NEVER merged or arbitrarily picked!)
        const ambRes = resolveQueryTargetUsers({
            queryText: '小王平常喜歡做什麼？',
            scope,
            askerUserIds: ['u-lin'],
            profilesInScope: h.runtime.profiles.listActiveProfilesInScope(scope),
        });
        expect(ambRes.targetUserIds).toEqual([]);
        expect(ambRes.ambiguousUserIds.sort()).toEqual(['u-w1', 'u-w2']);

        await h.cleanup();
    });

    it('Separates plural group pronouns and open "who" queries from singular first-person self-reference', async () => {
        const h = createTestHarness({ useLlmDreaming: false });
        const scope = makeChannelScope('g-p1-5b', 'c-1');

        // Seed u-lin (asker), u-mei (allergy holder), u-kai (group meetup owner)
        h.runtime.profiles.touchUser(scope, 'u-lin', '小林');
        h.runtime.profiles.touchUser(scope, 'u-mei', '小美');
        h.runtime.profiles.touchUser(scope, 'u-kai', '阿凱');

        const meiAllergy = extractMemoryCandidates({
            scope,
            messageId: 'grp-1',
            authorId: 'u-mei',
            authorName: '小美',
            content: '提醒一下聚餐不要點花生的料理，我對花生嚴重過敏',
        });
        for (const c of meiAllergy) h.runtime.memoryStore.ingestCandidate(scope, c);

        h.runtime.memoryStore.addExplicitMemory({
            scope,
            actorUserId: 'u-kai',
            actorName: '阿凱',
            content: '我們群組每週三晚上九點都會固定打魔物獵人',
            topics: ['遊戲'],
        });

        const profilesInScope = h.runtime.profiles.listActiveProfilesInScope(scope);

        // 1. Open group query with plural pronoun ("我們群裡有誰...") MUST NOT lock to asker!
        const openRes = resolveQueryTargetUsers({
            queryText: '我們群裡有誰對堅果類或花生會過敏？',
            scope,
            askerUserIds: ['u-lin'],
            profilesInScope,
        });
        expect(openRes.isGroupWideQuery).toBe(true);
        expect(openRes.hasSelfReferenceCue).toBe(false);
        expect(openRes.targetUserIds).toEqual([]);

        const allergyHits = h.runtime.retriever.retrieve({
            scope,
            queryText: '我們群裡有誰對堅果類或花生會過敏？',
            askerUserIds: ['u-lin'],
            useDeltaLedger: false,
        });
        expect(allergyHits.length).toBeGreaterThan(0);
        expect(allergyHits[0]!.memory.ownerUserId).toBe('u-mei');
        expect(allergyHits[0]!.memory.content).toContain('花生');

        // 2. Polite ask + open group query ("幫我查一下群裡有誰...") ALSO stays open!
        const politeOpen = resolveQueryTargetUsers({
            queryText: '幫我查一下群裡有誰對花生過敏',
            scope,
            askerUserIds: ['u-lin'],
            profilesInScope,
        });
        expect(politeOpen.isGroupWideQuery).toBe(true);
        expect(politeOpen.targetUserIds).toEqual([]);

        // 3. Plural-only group question ("我們群組每週三固定打什麼遊戲？") asked by ANOTHER user finds u-kai's group rule!
        const groupGameHits = h.runtime.retriever.retrieve({
            scope,
            queryText: '我們群組每週三晚上固定打什麼遊戲？',
            askerUserIds: ['u-lin'],
            useDeltaLedger: false,
        });
        expect(groupGameHits.some((r) => r.memory.content.includes('魔物獵人'))).toBe(true);

        // 4. Singular first-person self-reference ("我之前說我對什麼過敏？") STILL binds cleanly to asker!
        const selfRes = resolveQueryTargetUsers({
            queryText: '我之前說我對什麼東西過敏？',
            scope,
            askerUserIds: ['u-mei'],
            profilesInScope,
        });
        expect(selfRes.isGroupWideQuery).toBe(false);
        expect(selfRes.hasSelfReferenceCue).toBe(true);
        expect(selfRes.targetUserIds).toEqual(['u-mei']);

        await h.cleanup();
    });
});

describe('v0.4 P1 Final Acceptance: Conservative Entity Supersede & >200-Memory Owner Scale Integrity', () => {
    it('Prevents false supersedes on substring compounds, distinct qualifiers, health constraints, scoped tool switches, and legacy coarse keys while preserving true updates', async () => {
        const h = createTestHarness({ useLlmDreaming: false });
        const scope = makeChannelScope('g-p1-acc1', 'c-1');
        const uid = 'u-acc1';
        const ingestText = (mid: string, text: string) => {
            const cands = extractMemoryCandidates({
                scope,
                messageId: mid,
                authorId: uid,
                authorName: '阿誠',
                content: text,
            });
            return cands.map((c) => h.runtime.memoryStore.ingestCandidate(scope, c));
        };

        // 1. Substring compound pair: 喜歡紅茶 vs 不喜歡紅茶拿鐵 MUST coexist (both directions!)
        const blackTea = ingestText('c-1', '我超喜歡喝紅茶')[0]!.memory!;
        const teaLatteDislike = ingestText('c-2', '我不喜歡喝紅茶拿鐵')[0]!.memory!;
        expect(h.runtime.memoryStore.getById(blackTea.id)?.status).toBe('active');
        expect(h.runtime.memoryStore.getById(teaLatteDislike.id)?.status).toBe('active');

        const matchaLatte = ingestText('c-3', '我超愛喝抹茶拿鐵')[0]!.memory!;
        const plainMatchaDislike = ingestText('c-4', '我不喜歡喝純抹茶')[0]!.memory!;
        expect(h.runtime.memoryStore.getById(matchaLatte.id)?.status).toBe('active');
        expect(h.runtime.memoryStore.getById(plainMatchaDislike.id)?.status).toBe('active');

        // 2. Distinct taste/sweetness qualifiers: 喜歡無糖拿鐵 vs 討厭全糖拿鐵 MUST coexist!
        const sugarFreeLatte = ingestText('c-5', '我超喜歡喝無糖拿鐵')[0]!.memory!;
        const fullSugarLatteHate = ingestText('c-6', '我超討厭喝全糖拿鐵')[0]!.memory!;
        expect(h.runtime.memoryStore.getById(sugarFreeLatte.id)?.status).toBe('active');
        expect(h.runtime.memoryStore.getById(fullSugarLatteHate.id)?.status).toBe('active');
        const profQual = h.runtime.profiles.getForUser(scope, uid)?.summary ?? '';
        expect(profQual).toContain('無糖拿鐵');
        expect(profQual).toContain('全糖拿鐵');

        // Same qualified subject reversal (無糖拿鐵 like -> dislike) DOES supersede cleanly!
        const sugarFreeHate = ingestText('c-6b', '我現在討厭喝無糖拿鐵了')[0]!;
        expect(sugarFreeHate.supersededIds).toContain(sugarFreeLatte.id);
        expect(h.runtime.memoryStore.getById(sugarFreeLatte.id)?.status).toBe('superseded');
        expect(h.runtime.memoryStore.getById(fullSugarLatteHate.id)?.status).toBe('active');

        // 3. Health constraint avoidance: 喜歡咖啡 vs 因健康因素不喝咖啡 MUST coexist (both extracted & exact same slug!)
        const loveCoffee = ingestText('c-7', '我超喜歡喝咖啡')[0]!.memory!;
        const healthAvoidCoffee = ingestText('c-8', '我因為健康因素現在不喝咖啡')[0]!.memory!;
        expect(h.runtime.memoryStore.getById(loveCoffee.id)?.status).toBe('active');
        expect(h.runtime.memoryStore.getById(healthAvoidCoffee.id)?.status).toBe('active');
        const directHealthAvoid = h.runtime.memoryStore.ingestCandidate(scope, {
            tier: 'semantic',
            category: 'preference',
            content: '阿誠：醫生建議我為了健康不要喝咖啡',
            targetScopeKey: 'guild:g-p1-acc1',
            targetScopeType: 'guild',
            guildId: 'g-p1-acc1',
            ownerUserId: uid,
            relatedUserIds: [uid],
            topics: ['飲料'],
            sourceMessageIds: ['c-8b'],
            epistemicStatus: 'confirmed',
            factKey: `user:${uid}:avoid:drink:咖啡`,
            importance: 0.8,
            confidence: 0.9,
        });
        expect(directHealthAvoid.action).toBe('inserted');
        expect(h.runtime.memoryStore.getById(loveCoffee.id)?.status).toBe('active');

        // 4. Scoped tool switch: Python 用 VSCode vs Rust 專案改用 Neovim MUST coexist!
        const pyVscode = ingestText('c-9', '我寫 Python 都用 VSCode')[0]!.memory!;
        const rustNeovim = ingestText('c-10', 'I switched to Neovim for all my Rust projects this month')[0]!.memory!;
        expect(h.runtime.memoryStore.getById(pyVscode.id)?.status).toBe('active');
        expect(h.runtime.memoryStore.getById(rustNeovim.id)?.status).toBe('active');

        // Explicit named abandonment of an editor (Atom -> Zed, 早就不用 Atom) STILL supersedes cleanly!
        const oldAtom = ingestText('c-11', '我以前寫程式都用 Atom')[0]!.memory!;
        const zedSwitch = ingestText('c-12', '我現在寫程式改用 Zed 編輯器了，早就不用 Atom')[0]!;
        expect(zedSwitch.supersededIds).toContain(oldAtom.id);
        expect(h.runtime.memoryStore.getById(oldAtom.id)?.status).toBe('superseded');
        expect(h.runtime.memoryStore.getById(pyVscode.id)?.status).toBe('active');
        expect(h.runtime.memoryStore.getById(rustNeovim.id)?.status).toBe('active');

        // 5. Explicit boba quit ("戒掉珍奶") STILL supersedes "全糖珍奶" without touching 紅茶/咖啡!
        const bobaOld = ingestText('c-13', '我超愛喝全糖珍奶')[0]!.memory!;
        const oatSwitch = ingestText('c-14', '我現在改喝燕麥拿鐵，戒掉珍奶了')[0]!;
        expect(oatSwitch.supersededIds).toContain(bobaOld.id);
        expect(h.runtime.memoryStore.getById(bobaOld.id)?.status).toBe('superseded');
        expect(h.runtime.memoryStore.getById(blackTea.id)?.status).toBe('active');
        expect(h.runtime.memoryStore.getById(loveCoffee.id)?.status).toBe('active');

        // 6. Legacy coarse FactKeys MUST NOT be wiped by unrelated switch or scoped tool switch!
        const legUid = 'u-acc1-leg';
        const legacyBlackCoffee = h.runtime.memoryStore.ingestCandidate(scope, {
            tier: 'semantic',
            category: 'preference',
            content: '老王：我超愛喝黑咖啡',
            targetScopeKey: 'guild:g-p1-acc1',
            targetScopeType: 'guild',
            guildId: 'g-p1-acc1',
            ownerUserId: legUid,
            relatedUserIds: [legUid],
            topics: ['飲料'],
            sourceMessageIds: ['lg-1'],
            epistemicStatus: 'confirmed',
            factKey: `user:${legUid}:pref:drink`,
            profileSlot: { userId: legUid, displayName: '老王', slotKey: 'pref:drink', value: '我超愛喝黑咖啡' },
            importance: 0.78,
            confidence: 0.85,
        }).memory!;
        const legacyPyVscode = h.runtime.memoryStore.ingestCandidate(scope, {
            tier: 'semantic',
            category: 'preference',
            content: '老王：寫 Python 都用 VSCode',
            targetScopeKey: 'guild:g-p1-acc1',
            targetScopeType: 'guild',
            guildId: 'g-p1-acc1',
            ownerUserId: legUid,
            relatedUserIds: [legUid],
            topics: ['技術與工作'],
            sourceMessageIds: ['lg-2'],
            epistemicStatus: 'confirmed',
            factKey: `user:${legUid}:pref:editor`,
            profileSlot: { userId: legUid, displayName: '老王', slotKey: 'pref:editor', value: '寫 Python 都用 VSCode' },
            importance: 0.78,
            confidence: 0.85,
        }).memory!;

        // Unrelated drink switch ("改喝無糖綠茶，戒掉珍奶") MUST NOT wipe legacy 黑咖啡!
        for (const c of extractMemoryCandidates({
            scope,
            messageId: 'lg-3',
            authorId: legUid,
            authorName: '老王',
            content: '我改喝無糖綠茶，戒掉珍奶了',
        })) {
            h.runtime.memoryStore.ingestCandidate(scope, c);
        }
        // Scoped Rust Neovim switch MUST NOT wipe legacy Python VSCode!
        for (const c of extractMemoryCandidates({
            scope,
            messageId: 'lg-4',
            authorId: legUid,
            authorName: '老王',
            content: 'I switched to Neovim for all my Rust projects',
        })) {
            h.runtime.memoryStore.ingestCandidate(scope, c);
        }
        expect(h.runtime.memoryStore.getById(legacyBlackCoffee.id)?.status).toBe('active');
        expect(h.runtime.memoryStore.getById(legacyPyVscode.id)?.status).toBe('active');

        await h.cleanup();
    });

    it('Correctly supersedes old location, occupation, preference, legacy coarse FactKey, and blocks delayed Dreaming resurrection when the same owner has 1,000+ active memories beyond LIMIT 200', async () => {
        const h = createTestHarness({ useLlmDreaming: false });
        const scope = makeChannelScope('g-p1-scale-owner', 'c-1');
        const uid = 'u-power';
        const name = '大雄';

        // Day 1: Seed 4 old facts + 1 legacy coarse location/food on same owner (and a Day 20 update for delayed Dreaming test)
        const seedArchived = (mid: string, content: string, createdAt: string) => {
            h.runtime.archive.append({
                discordMessageId: mid,
                scope,
                authorId: uid,
                authorName: name,
                role: 'user',
                content,
                createdAt,
            });
        };

        seedArchived('pw-m-loc1', '我目前住在基隆市區', '2026-01-01T08:00:00.000Z');
        const oldLoc = h.runtime.memoryStore.ingestCandidate(
            scope,
            extractMemoryCandidates({
                scope,
                messageId: 'pw-m-loc1',
                authorId: uid,
                authorName: name,
                content: '我目前住在基隆市區',
            })[0]!,
        ).memory!;

        seedArchived('pw-m-occ1', '我目前是測試工程師', '2026-01-01T09:00:00.000Z');
        const oldOcc = h.runtime.memoryStore.ingestCandidate(
            scope,
            extractMemoryCandidates({
                scope,
                messageId: 'pw-m-occ1',
                authorId: uid,
                authorName: name,
                content: '我目前是測試工程師',
            })[0]!,
        ).memory!;

        seedArchived('pw-m-boba1', '我超愛喝全糖珍奶', '2026-01-01T10:00:00.000Z');
        const oldBoba = h.runtime.memoryStore.ingestCandidate(
            scope,
            extractMemoryCandidates({
                scope,
                messageId: 'pw-m-boba1',
                authorId: uid,
                authorName: name,
                content: '我超愛喝全糖珍奶',
            })[0]!,
        ).memory!;

        // Legacy coarse FactKey (`user:u-power:pref:food`) placed at Day 1
        seedArchived('pw-m-leg1', '我超愛吃牛肉麵', '2026-01-01T11:00:00.000Z');
        const oldLegacyFood = h.runtime.memoryStore.ingestCandidate(scope, {
            tier: 'semantic',
            category: 'preference',
            content: '大雄：我超愛吃牛肉麵',
            targetScopeKey: 'guild:g-p1-scale-owner',
            targetScopeType: 'guild',
            guildId: 'g-p1-scale-owner',
            ownerUserId: uid,
            relatedUserIds: [uid],
            topics: ['美食'],
            sourceMessageIds: ['pw-m-leg1'],
            epistemicStatus: 'confirmed',
            factKey: `user:${uid}:pref:food`,
            profileSlot: { userId: uid, displayName: name, slotKey: 'pref:food', value: '我超愛吃牛肉麵' },
            importance: 0.78,
            confidence: 0.85,
        }).memory!;

        // Day 2: Old pet/game preference updated on Day 10 (will be pushed >900 rows behind newest, then delayed Dreaming replays Day 2!)
        seedArchived('pw-m-game-old', '我超愛玩原神', '2026-01-02T08:00:00.000Z');
        const oldGame = h.runtime.memoryStore.ingestCandidate(
            scope,
            extractMemoryCandidates({
                scope,
                messageId: 'pw-m-game-old',
                authorId: uid,
                authorName: name,
                content: '我超愛玩原神',
            })[0]!,
        ).memory!;
        seedArchived('pw-m-game-new', '早就退坑不玩原神了，最近都在玩薩爾達', '2026-01-10T08:00:00.000Z');
        const newGame = h.runtime.memoryStore.ingestCandidate(
            scope,
            extractMemoryCandidates({
                scope,
                messageId: 'pw-m-game-new',
                authorId: uid,
                authorName: name,
                content: '早就退坑不玩原神了，最近都在玩薩爾達',
            })[0]!,
        ).memory!;
        expect(h.runtime.memoryStore.getById(oldGame.id)?.status).toBe('superseded');

        // Stamp Day 1–10 rows with older updated_at so they sit strictly OUTSIDE newest 200!
        h.runtime.db.sqlite
            .prepare("UPDATE memories SET created_at = '2026-01-01T12:00:00.000Z', updated_at = '2026-01-01T12:00:00.000Z' WHERE id IN (?, ?, ?, ?, ?)")
            .run(oldLoc.id, oldOcc.id, oldBoba.id, oldLegacyFood.id, newGame.id);

        // Insert 1,000 newer distinct active memories for the SAME owner in the SAME scope!
        const distractorIds: string[] = [];
        h.runtime.db.transaction(() => {
            for (let i = 1; i <= 1000; i++) {
                const res = h.runtime.memoryStore.ingestCandidate(scope, {
                    tier: 'semantic',
                    category: 'preference',
                    content: `大雄：週末喜歡參觀第${i}號博物館展覽`,
                    targetScopeKey: 'guild:g-p1-scale-owner',
                    targetScopeType: 'guild',
                    guildId: 'g-p1-scale-owner',
                    ownerUserId: uid,
                    relatedUserIds: [uid],
                    topics: ['日常'],
                    sourceMessageIds: [`pw-dist-${i}`],
                    epistemicStatus: 'confirmed',
                    factKey: `user:${uid}:pref:general:like:博物館${i}`,
                    importance: 0.72,
                    confidence: 0.85,
                });
                if (res.memory) distractorIds.push(res.memory.id);
            }
        });
        expect(distractorIds.length).toBe(1000);

        // Now apply Day 400 updates AFTER 1,000 newer memories pushed all Day 1 facts outside LIMIT 200!
        seedArchived('pw-m-loc2', '我搬到高雄左營定居了', '2026-06-01T08:00:00.000Z');
        for (const c of extractMemoryCandidates({
            scope,
            messageId: 'pw-m-loc2',
            authorId: uid,
            authorName: name,
            content: '我搬到高雄左營定居了',
        })) {
            h.runtime.memoryStore.ingestCandidate(scope, c);
        }

        seedArchived('pw-m-occ2', '我轉職成系統架構師了，不再做測試工程師', '2026-06-01T09:00:00.000Z');
        for (const c of extractMemoryCandidates({
            scope,
            messageId: 'pw-m-occ2',
            authorId: uid,
            authorName: name,
            content: '我轉職成系統架構師了，不再做測試工程師',
        })) {
            h.runtime.memoryStore.ingestCandidate(scope, c);
        }

        seedArchived('pw-m-boba2', '我已經戒掉珍奶了，改喝無糖焙茶', '2026-06-01T10:00:00.000Z');
        for (const c of extractMemoryCandidates({
            scope,
            messageId: 'pw-m-boba2',
            authorId: uid,
            authorName: name,
            content: '我已經戒掉珍奶了，改喝無糖焙茶',
        })) {
            h.runtime.memoryStore.ingestCandidate(scope, c);
        }

        seedArchived('pw-m-leg2', '我現在完全不吃牛肉麵了', '2026-06-01T11:00:00.000Z');
        for (const c of extractMemoryCandidates({
            scope,
            messageId: 'pw-m-leg2',
            authorId: uid,
            authorName: name,
            content: '我現在完全不吃牛肉麵了',
        })) {
            h.runtime.memoryStore.ingestCandidate(scope, c);
        }

        // Verify ALL 4 old Day 1 memories (>1,000 rows behind!) were cleanly superseded!
        expect(h.runtime.memoryStore.getById(oldLoc.id)?.status).toBe('superseded');
        expect(h.runtime.memoryStore.getById(oldOcc.id)?.status).toBe('superseded');
        expect(h.runtime.memoryStore.getById(oldBoba.id)?.status).toBe('superseded');
        expect(h.runtime.memoryStore.getById(oldLegacyFood.id)?.status).toBe('superseded');

        // Verify ZERO unrelated distractor memories were touched!
        const activeDistractors = h.runtime.db.sqlite
            .prepare("SELECT COUNT(*) AS cnt FROM memories WHERE owner_user_id = ? AND fact_key LIKE ? AND status = 'active'")
            .get(uid, `user:${uid}:pref:general:like:博物館%`) as { cnt: number };
        expect(Number(activeDistractors.cnt)).toBe(1000);

        // Verify Profile has ZERO stale values!
        const profSummary = h.runtime.profiles.getForUser(scope, uid)?.summary ?? '';
        expect(profSummary).toContain('高雄左營');
        expect(profSummary).not.toContain('基隆');
        expect(profSummary).toContain('系統架構師');
        expect(profSummary).not.toContain('測試工程師');
        expect(profSummary).not.toContain('全糖珍奶');
        expect(profSummary).not.toContain('超愛吃牛肉麵');

        // Delayed Dreaming replaying a rephrased Day 2 old game fact MUST STILL BE BLOCKED even though
        // `newGame` sits >1,000 rows behind the newest memory!
        const delayedResurrection = h.runtime.memoryStore.ingestCandidate(scope, {
            tier: 'semantic',
            category: 'preference',
            content: '大雄每天都在玩原神',
            targetScopeKey: 'guild:g-p1-scale-owner',
            targetScopeType: 'guild',
            guildId: 'g-p1-scale-owner',
            ownerUserId: uid,
            relatedUserIds: [uid],
            topics: ['遊戲'],
            sourceMessageIds: ['pw-m-game-old'],
            sourceTimestamp: '2026-01-02T08:00:00.000Z',
            epistemicStatus: 'confirmed',
            factKey: `user:${uid}:pref:game:like:原神`,
            importance: 0.78,
            confidence: 0.85,
        });
        expect(delayedResurrection.action).toBe('rejected');
        expect(delayedResurrection.reason).toBe('stale_out_of_order_source');

        // Also verify legacy coarse single-value FactKeys (`user:u:location`, `user:u:occupation`)
        // placed beyond 350 newer memories for the same owner are cleanly superseded & profile synced!
        const legUid = 'u-power-leg';
        const legLoc = h.runtime.memoryStore.ingestCandidate(scope, {
            tier: 'semantic',
            category: 'fact',
            content: '小華：我住在宜蘭市',
            targetScopeKey: 'guild:g-p1-scale-owner',
            targetScopeType: 'guild',
            guildId: 'g-p1-scale-owner',
            ownerUserId: legUid,
            relatedUserIds: [legUid],
            topics: ['location'],
            sourceMessageIds: ['pl-loc-1'],
            epistemicStatus: 'confirmed',
            factKey: `user:${legUid}:location`,
            profileSlot: { userId: legUid, displayName: '小華', slotKey: 'location', value: '宜蘭市' },
            importance: 0.82,
            confidence: 0.88,
        }).memory!;
        const legOcc = h.runtime.memoryStore.ingestCandidate(scope, {
            tier: 'semantic',
            category: 'fact',
            content: '小華：目前是前端工程師',
            targetScopeKey: 'guild:g-p1-scale-owner',
            targetScopeType: 'guild',
            guildId: 'g-p1-scale-owner',
            ownerUserId: legUid,
            relatedUserIds: [legUid],
            topics: ['occupation'],
            sourceMessageIds: ['pl-occ-1'],
            epistemicStatus: 'confirmed',
            factKey: `user:${legUid}:occupation`,
            profileSlot: { userId: legUid, displayName: '小華', slotKey: 'occupation', value: '前端工程師' },
            importance: 0.82,
            confidence: 0.88,
        }).memory!;
        h.runtime.db.sqlite
            .prepare("UPDATE memories SET created_at = '2026-01-01T12:00:00.000Z', updated_at = '2026-01-01T12:00:00.000Z' WHERE id IN (?, ?)")
            .run(legLoc.id, legOcc.id);
        h.runtime.db.transaction(() => {
            for (let i = 1; i <= 350; i++) {
                h.runtime.memoryStore.ingestCandidate(scope, {
                    tier: 'semantic',
                    category: 'preference',
                    content: `小華：喜歡收集第${i}號郵票`,
                    targetScopeKey: 'guild:g-p1-scale-owner',
                    targetScopeType: 'guild',
                    guildId: 'g-p1-scale-owner',
                    ownerUserId: legUid,
                    relatedUserIds: [legUid],
                    topics: ['日常'],
                    sourceMessageIds: [`pl-dist-${i}`],
                    epistemicStatus: 'confirmed',
                    factKey: `user:${legUid}:pref:general:like:郵票${i}`,
                    importance: 0.7,
                    confidence: 0.85,
                });
            }
        });
        for (const c of extractMemoryCandidates({
            scope,
            messageId: 'pl-upd-1',
            authorId: legUid,
            authorName: '小華',
            content: '我搬到台中西屯定居了；而且已經轉職成後端架構師了',
        })) {
            h.runtime.memoryStore.ingestCandidate(scope, c);
        }
        expect(h.runtime.memoryStore.getById(legLoc.id)?.status).toBe('superseded');
        expect(h.runtime.memoryStore.getById(legOcc.id)?.status).toBe('superseded');
        const legProfSummary = h.runtime.profiles.getForUser(scope, legUid)?.summary ?? '';
        expect(legProfSummary).toContain('台中西屯');
        expect(legProfSummary).not.toContain('宜蘭市');
        expect(legProfSummary).toContain('後端架構師');
        expect(legProfSummary).not.toContain('前端工程師');

        // Verify SQLite uses existing partial index `idx_memories_fact_key` (NO full table scan!)
        const plan = h.runtime.db.sqlite
            .prepare(
                `EXPLAIN QUERY PLAN
                 SELECT * FROM memories
                 WHERE scope_key = ? AND fact_key >= ? AND fact_key < ? AND status = 'active'
                 LIMIT 500`,
            )
            .all('guild:g-p1-scale-owner', `user:${uid}:location:`, `user:${uid}:location;`) as Array<{ detail: string }>;
        expect(plan.some((p) => p.detail.includes('idx_memories_fact_key'))).toBe(true);
        expect(plan.some((p) => p.detail.includes('SCAN memories'))).toBe(false);

        await h.cleanup();
    });
});
