import { parseStoryUiMarkup, type StoryUiBlockSegment } from '#story-ui/scan';

const PREVIEW_MARKUP = `<story-ui>
  <Frame title="오래된 정원" subtitle="기록">
    문 너머에서 바람이 불어와요.
    <Notice title="온실 경보" tone="caution">유리 지붕 한쪽이 깨져 있어요.</Notice>
    <Message sender="정원사">거기 누구 있어요?</Message>
    <Message side="right">길을 잃었어요.</Message>
    <Post title="정원 관리 일지" author="정원사" time="어제">밤마다 분수대 근처에서 발소리가 들린다.</Post>
    <Row>
      <Stat label="남은 등불" value="3" />
      <Gauge label="기력" value="62" max="100" />
    </Row>
    <KeyValue>
      <Item label="시각">자정 무렵</Item>
      <Item label="날씨">안개</Item>
    </KeyValue>
    <Tabs>
      <Tab title="지도">북쪽 온실까지 두 갈래 길이 있어요.</Tab>
      <Tab title="수첩">분수대의 물은 마시지 말 것.</Tab>
    </Tabs>
    <Field name="note" label="메모" placeholder="단서를 적어 두세요" />
    <Row>
      <Button action="unlock" variant="primary">열쇠로 연다</Button>
      <Button action="enter">온실로 들어간다</Button>
    </Row>
  </Frame>
</story-ui>`;

export const storyUiPreview: StoryUiBlockSegment = {
  kind: 'ui',
  id: 'theme-preview',
  start: 0,
  end: PREVIEW_MARKUP.length,
  markup: PREVIEW_MARKUP,
  doc: parseStoryUiMarkup(PREVIEW_MARKUP),
};
