<?php

namespace Drupal\Tests\contribkanban_users\Kernel;

use Drupal\contribkanban_users\GravatarFieldItemList;
use Drupal\KernelTests\Core\Entity\EntityKernelTestBase;
use Drupal\user\Entity\User;
use GuzzleHttp\Client;
use GuzzleHttp\Exception\ClientException;
use GuzzleHttp\Psr7\Request;
use GuzzleHttp\Psr7\Response;
use PHPUnit\Framework\Attributes\Group;
use PHPUnit\Framework\Attributes\RunTestsInSeparateProcesses;
use Psr\Http\Message\ResponseInterface;
use Psr\Http\Message\StreamInterface;

/**
 * Verifies contribkanban_users adds expected base fields to User entity.
 */
#[Group('contribkanban_users')]
#[RunTestsInSeparateProcesses]
class UserBaseFieldsTest extends EntityKernelTestBase {

  /**
   * {@inheritdoc}
   */
  protected static $modules = ['contribkanban_users'];

  /**
   * Tests that the user entity has the drupal.org base fields.
   */
  public function testUserBaseFieldsExist(): void {
    $field_definitions = \Drupal::service('entity_field.manager')
      ->getBaseFieldDefinitions('user');

    $this->assertArrayHasKey('drupalorg_username', $field_definitions);
    $this->assertArrayHasKey('drupalorg_uid', $field_definitions);
    $this->assertArrayHasKey('mail_hash', $field_definitions);
  }

  /**
   * Tests the drupalorg_username field definition.
   */
  public function testDrupalorgUsernameFieldDefinition(): void {
    $field_definitions = \Drupal::service('entity_field.manager')
      ->getBaseFieldDefinitions('user');

    $field = $field_definitions['drupalorg_username'];
    $this->assertEquals('string', $field->getType());
    $this->assertEquals(255, $field->getSetting('max_length'));
  }

  /**
   * Tests the drupalorg_uid field definition.
   */
  public function testDrupalorgUidFieldDefinition(): void {
    $field_definitions = \Drupal::service('entity_field.manager')
      ->getBaseFieldDefinitions('user');

    $field = $field_definitions['drupalorg_uid'];
    $this->assertEquals('string', $field->getType());
    $this->assertEquals(255, $field->getSetting('max_length'));
  }

  /**
   * Tests that mail_hash is a computed field.
   */
  public function testMailHashFieldIsComputed(): void {
    $field_definitions = \Drupal::service('entity_field.manager')
      ->getBaseFieldDefinitions('user');

    $field = $field_definitions['mail_hash'];
    $this->assertTrue($field->isComputed());
  }

  /**
   * Tests that mail_hash computes its value with GravatarFieldItemList.
   */
  public function testMailHashFieldUsesGravatarFieldItemList(): void {
    $mock_client = $this->createMock(Client::class);
    $mock_client->expects($this->never())->method('get');
    $this->container->set('drupalorg_client', $mock_client);

    $user = User::create([
      'name' => 'hashtest',
      'mail' => 'Test@Example.com',
    ]);
    $user->save();

    $field_list = $user->get('mail_hash');
    $this->assertInstanceOf(GravatarFieldItemList::class, $field_list);
    $first = $field_list->first();
    $this->assertNotNull($first);
    $this->assertEquals(md5('test@example.com'), $first->getValue()['value']);
  }

  /**
   * Tests that saving looks up the drupal.org UID for a username.
   */
  public function testPresaveFetchesDrupalorgUidWhenUsernameSet(): void {
    $stream = $this->createMock(StreamInterface::class);
    $stream->method('getContents')
      ->willReturn(json_encode(['list' => [['uid' => '12345']]]));

    $response = $this->createMock(ResponseInterface::class);
    $response->method('getBody')->willReturn($stream);

    $mock_client = $this->createMock(Client::class);
    $mock_client->expects($this->once())
      ->method('get')
      ->with('user.json?name=mglaman')
      ->willReturn($response);

    $this->container->set('drupalorg_client', $mock_client);

    $user = User::create([
      'name' => 'testuser',
      'mail' => 'test@example.com',
      'drupalorg_username' => 'mglaman',
    ]);
    $user->save();

    $this->assertEquals('12345', $user->get('drupalorg_uid')->value);
  }

  /**
   * Tests that saving works when drupal.org refuses the lookup.
   */
  public function testPresaveSavesWhenDrupalorgLookupFails(): void {
    $mock_client = $this->createMock(Client::class);
    $mock_client->expects($this->once())
      ->method('get')
      ->with('user.json?name=mglaman')
      ->willThrowException(new ClientException(
        'Client error: 403 Forbidden',
        new Request('GET', 'user.json?name=mglaman'),
        new Response(403),
      ));
    $this->container->set('drupalorg_client', $mock_client);

    $user = User::create([
      'name' => 'testuser4',
      'mail' => 'test4@example.com',
      'drupalorg_username' => 'mglaman',
    ]);
    $user->save();

    $this->assertFalse($user->isNew());
    $this->assertEquals('mglaman', $user->get('drupalorg_username')->value);
    $this->assertTrue($user->get('drupalorg_uid')->isEmpty());
  }

  /**
   * Tests that saving skips the lookup when the UID is set.
   */
  public function testPresaveSkipsApiCallWhenUidAlreadySet(): void {
    $mock_client = $this->createMock(Client::class);
    $mock_client->expects($this->never())->method('get');
    $this->container->set('drupalorg_client', $mock_client);

    $user = User::create([
      'name' => 'testuser2',
      'mail' => 'test2@example.com',
      'drupalorg_username' => 'mglaman',
      'drupalorg_uid' => '12345',
    ]);
    $user->save();

    $this->assertEquals('12345', $user->get('drupalorg_uid')->value);
  }

  /**
   * Tests that saving skips the lookup without a username.
   */
  public function testPresaveSkipsApiCallWhenUsernameEmpty(): void {
    $mock_client = $this->createMock(Client::class);
    $mock_client->expects($this->never())->method('get');
    $this->container->set('drupalorg_client', $mock_client);

    $user = User::create([
      'name' => 'testuser3',
      'mail' => 'test3@example.com',
    ]);
    $user->save();

    $this->assertTrue($user->get('drupalorg_uid')->isEmpty());
  }

}
